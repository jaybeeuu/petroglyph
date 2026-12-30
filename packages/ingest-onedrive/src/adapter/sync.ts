import { consoleLogger, type Logger } from "@petroglyph/core";
import type { EventLogWriter } from "@petroglyph/events";
import type { StagedObjectStore } from "@petroglyph/staging-contracts";
import type { DeltaCursorStore } from "../delta/delta-cursor-store.js";
import { isLiveProfile, type ProfileLivenessCheck } from "../liveness.js";
import {
  type DeltaWalkProfile,
  type FileChangeEvent,
  type DeltaWalkFailure,
  walkDelta,
} from "../delta/delta-walk.js";
import type { GraphClient } from "../tokens/graph-client.js";
import { processChange } from "../land/process-change.js";

export interface DeltaSyncResult {
  outcome: "completed" | "failed";
  landed: number;
  deleted: number;
  skipped: number;
  /** Delta pages fetched and classified by this invocation, across profiles. */
  pagesCompleted: number;
  /**
   * Whole pages left for a later invocation: 0 when the walk reached its
   * terminal change token and no profiles remain, null when pages or profiles
   * remain. Graph's delta reports no total, so "some remain" is the most a
   * deferred walk can honestly say.
   */
  pagesRemaining: number | null;
}

/**
 * A continuation for one profile. A bell covering one profile defers with its
 * resume link; a bell covering several walks one and hands every remaining
 * profile on with no resume link, so each gets its own invocation. The resume
 * link is the FIFO deduplication basis for a deferred walk: two sends of the
 * same `profileId:resumeLink` are the same continuation.
 */
export interface DeltaContinuation {
  connection: { userId: string; provider: string };
  /** The one profile the continuation's invocation must walk. */
  profileId: string;
  /** Present only when the walk deferred: the `@odata.nextLink` it stopped on. */
  resumeLink?: string;
}

export interface RunDeltaSyncOptions {
  client: GraphClient;
  store: StagedObjectStore;
  eventLog: EventLogWriter;
  deltaCursorStore: DeltaCursorStore;
  connection: { userId: string; provider: string };
  profiles: DeltaWalkProfile[];
  /** Strong read of the profile row, checked before landing each file. */
  isProfileLive?: ProfileLivenessCheck;
  /** First-call (no token) full-enumeration URL, and the reset URL after a 410. */
  initialUrl: string;
  /**
   * A continuation's resume link from the bell. When present, the walk starts
   * there instead of at the stored cursor, because the stored cursor names the
   * last finished walk while this message carries a mid-walk position.
   */
  resumeLink?: string;
  /** Pages this invocation may walk; see DeltaWalkOptions.pageBudget. */
  pageBudget?: number;
  /**
   * Enqueues a continuation naming one profile: the next bell after a walk
   * spends its page budget, or the hand-off for a profile a multi-profile bell
   * did not walk. Required: a deferred walk with nothing to continue it stops
   * the catch-up dead.
   */
  requestContinuation: (continuation: DeltaContinuation) => Promise<void>;
  log?: Logger;
}

/**
 * The adapter's lambda driver: one bell/Sync-Now trigger → walk one eligible
 * profile's delta → fetch + gate + land every change → emit business events to
 * the registry.
 *
 * One walk per invocation, because the cursor is a per-profile read position
 * (petroglyph-n20i.11) and one profile's walk can spend the whole 180 s budget:
 * a connection-wide walk would move cursors for profiles it passed and could
 * run two profiles past the Lambda timeout. A bell covering several profiles
 * walks the first and hands every remaining profile on as its own continuation
 * message before the walk starts, so a failed or slow walk cannot strand them.
 * A profile-addressed continuation walks only that profile and fans out
 * nothing.
 *
 * The walker owns the change token; a failed walk processes nothing the walk
 * did not reach, and the caller redelivers. Each change's CE id is deterministic
 * (profileId:itemId:kind:version), so a redelivered trigger — or a restage of
 * the same revision — dedupes centrally at the event log, while two DISTINCT
 * updates to one item carry different eTags and so stay distinct.
 * landed/deleted count only writes the log accepted; a suppressed
 * re-emission ("deduped") counts as skipped.
 *
 * A walk that spends its page budget is not a failure: the page it did fetch is
 * already landed, the profile's cursor row stays at the last terminal
 * `@odata.deltaLink`, and a continuation bell carries the walk's resume
 * `@odata.nextLink` on. That keeps one invocation well inside the Lambda
 * timeout, which a first walk over a whole drive never was — and it is why a
 * deferred walk logs at WARN: worth counting, not worth paging on.
 */
export async function runDeltaSync(options: RunDeltaSyncOptions): Promise<DeltaSyncResult> {
  const log = options.log ?? consoleLogger;
  const connection = options.connection;

  // Counted as the walk hands each page over; a failed walk still reports what
  // it managed to land, because a redelivery must be readable from the log.
  let landed = 0;
  let deleted = 0;
  let skipped = 0;
  let pagesCompleted = 0;
  let scheduledContinuations = 0;

  const [profile, ...remainingProfiles] = options.profiles;

  const completedResult = (pagesRemaining: number | null): DeltaSyncResult => ({
    outcome: "completed",
    landed,
    deleted,
    skipped,
    pagesCompleted,
    pagesRemaining,
  });

  const reportCancelled = (profileId: string): DeltaSyncResult => {
    log.info(`[adapter] delta walk stopped for deleted profile ${profileId}`);
    return completedResult(scheduledContinuations > 0 ? null : 0);
  };

  // Hand the remaining profiles on before walking: if this walk fails or runs
  // long, the others are already queued and are not stranded behind it. Each
  // continuation names one profile, so its invocation walks only that profile.
  // A profile deleted since the bell listing was read is not scheduled at all.
  for (const remaining of remainingProfiles) {
    if (!(await isLiveProfile(remaining.guard, options.isProfileLive))) {
      log.info(`[adapter] skipped continuation for deleted profile ${remaining.profileId}`);
      continue;
    }
    await options.requestContinuation({ connection, profileId: remaining.profileId });
    scheduledContinuations += 1;
  }

  if (profile === undefined) {
    return {
      outcome: "completed",
      landed,
      deleted,
      skipped,
      pagesCompleted,
      pagesRemaining: 0,
    };
  }

  const walk = await walkDelta({
    client: options.client,
    store: options.deltaCursorStore,
    profile,
    initialUrl: options.initialUrl,
    ...(options.resumeLink === undefined ? {} : { resumeLink: options.resumeLink }),
    ...(options.pageBudget === undefined ? {} : { pageBudget: options.pageBudget }),
    ...(options.isProfileLive === undefined ? {} : { isProfileLive: options.isProfileLive }),
    // Land each page as the walk hands it over: the walk holds nothing between
    // pages, so peak memory is one page's changes and one item's content, not
    // the whole drive (petroglyph-63vq). A throw here (S3, DynamoDB) rejects
    // the walk, so the cursor stays where it was and the retry re-walks the
    // page.
    handlePage: async (events) => {
      for (const change of events) {
        const outcome = await processChange(change, {
          graph: options.client,
          store: options.store,
          eventLog: options.eventLog,
          emissionId: emissionIdFor(change, log),
          ...(profile.guard === undefined ? {} : { guard: profile.guard }),
          ...(options.isProfileLive === undefined ? {} : { isProfileLive: options.isProfileLive }),
          log,
        });
        if (outcome === "landed") {
          landed += 1;
        } else if (outcome === "deleted") {
          deleted += 1;
        } else {
          // "deduped" lands here: the log already held source+id, so no write
          // happened and it must not inflate the landed/deleted counters.
          skipped += 1;
        }
      }
    },
  });
  pagesCompleted += walk.pagesCompleted;

  if (walk.outcome === "cancelled") {
    // The profile was deleted mid-walk. This is a clean stop, not a failure:
    // the page already handled was guarded, and no further page or continuation
    // is scheduled, so SQS must not redeliver the bell.
    return reportCancelled(profile.profileId);
  }

  if (walk.outcome === "failed") {
    // Page progress AND the cause: a failed walk that reports no page count is
    // indistinguishable from one that never started, and a bare count leaves
    // the operator needing a manual Graph probe. The line carries no token,
    // resume link or presigned URL — item ids only. The remaining profiles were
    // already handed on above, so SQS redelivering this bell retries only the
    // failed profile.
    log.error(
      `[adapter] delta walk failed for profile ${profile.profileId} ` +
        `after ${walk.pagesCompleted} page(s): ${describeFailure(walk.failure)}`,
    );
    return {
      outcome: "failed",
      landed,
      deleted,
      skipped,
      pagesCompleted,
      pagesRemaining: null,
    };
  }

  if (walk.resumeLink !== undefined) {
    // Re-read liveness immediately before the continuation send: a delete can
    // land after the walk's post-page check. A delete in the remaining gap still
    // has an unavoidable window, but the bell it leaves is a single no-op whose
    // invocation re-checks liveness and writes nothing.
    if (!(await isLiveProfile(profile.guard, options.isProfileLive))) {
      return reportCancelled(profile.profileId);
    }
    // A deferred walk leaves the cursor row untouched: the row holds only the
    // terminal `@odata.deltaLink` of a finished walk, and the continuation bell
    // carries this walk's transient `@odata.nextLink`. Every change this
    // invocation fetched is already in the event log, so a crash before the
    // terminal write leaves the previous cursor authoritative: the retry
    // re-walks the pages and the event log dedupes the repeats. Remaining
    // profiles were already handed on before this walk began.
    await options.requestContinuation({
      connection,
      profileId: profile.profileId,
      resumeLink: walk.resumeLink,
    });
    log.warn(
      `[adapter] delta walk deferred for profile ${profile.profileId}: ` +
        `${walk.pagesCompleted} page(s) completed, more remain — continuation enqueued`,
    );
    return {
      outcome: "completed",
      landed,
      deleted,
      skipped,
      pagesCompleted,
      pagesRemaining: null,
    };
  }

  return completedResult(scheduledContinuations > 0 ? null : 0);
}

/**
 * The failure cause in one line: the walk's reason, the page status or Graph
 * error code behind it, and the items it could not place. `reason` and
 * `unresolved` are always reported. `status` and `errorCode` appear when the
 * walk recorded them, both when both exist, and `ids` only when at least one
 * item is unplaced — a wedged profile names its own blockers.
 */
function describeFailure(failure: DeltaWalkFailure | undefined): string {
  if (failure === undefined) {
    return "cause unknown";
  }
  const parts = [`reason=${failure.reason}`];
  if (failure.status !== undefined) {
    parts.push(`status=${failure.status}`);
  }
  if (failure.errorCode !== undefined) {
    parts.push(`errorCode=${failure.errorCode}`);
  }
  parts.push(`unresolved=${failure.unresolvedItemIds.length}`);
  if (failure.unresolvedItemIds.length > 0) {
    parts.push(`ids=${failure.unresolvedItemIds.join(",")}`);
  }
  return parts.join(" ");
}

/**
 * The CE id for one change: deterministic on (profile, item, kind, version).
 * The eTag is the content version, so it is the segment that keeps two
 * distinct updates to one item from colliding; source+id is then unique per
 * event and id is reused only for a re-send of the same revision (CE v1.0.2).
 * A deleted item carries no version, so its id deliberately falls back to the
 * 3-part profile:item:kind. A file change with no eTag is unexpected (the
 * delta `$select` requests the top-level `eTag`), so it falls back too — and
 * logs at ERROR, because the absence means the page contract is wrong and the
 * second update would be silently suppressed as a duplicate.
 */
function emissionIdFor(change: FileChangeEvent, log: Logger): string {
  const id = `${change.profileId}:${change.itemId}:${change.kind}`;
  if (change.kind !== "file") {
    return id;
  }
  if (change.eTag === undefined) {
    log.error(
      `[adapter] item ${change.itemId} has no eTag; emission id ${id} is unversioned and a later update will be suppressed as a duplicate`,
    );
    return id;
  }
  return `${id}:${change.eTag}`;
}
