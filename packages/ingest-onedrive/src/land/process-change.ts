import { consoleLogger, type Logger } from "@petroglyph/core";
import type { EventLogWriteResult, EventLogWriter } from "@petroglyph/events";
import {
  detectType,
  type LiveProfileGuard,
  type StagedObjectStore,
} from "@petroglyph/staging-contracts";
import type { GraphClient } from "../tokens/graph-client.js";
import type { FileChangeEvent } from "../delta/delta-walk.js";
import { fetchItemContent } from "./fetch.js";
import { passesPreDownloadFilter } from "./gate.js";
import { landBytes } from "./land.js";
import { emitFileDeleted, emitFileStaged } from "./emit.js";
import { errorLabel } from "../error-label.js";

export type ProcessChangeOutcome =
  | "landed"
  | "deduped"
  | "skipped"
  | "gate-rejected"
  | "deleted"
  | "fetch-404"
  | "profile-deleted";

export interface ProcessChangeDeps {
  graph: GraphClient;
  store: StagedObjectStore;
  eventLog: EventLogWriter;
  /** CE id — reused on redelivery so the event log dedupes source+id. */
  emissionId: string;
  /** When present, every write commits only while the profile row is still live. */
  guard?: LiveProfileGuard;
  /**
   * Liveness precheck of the profile row, used to skip landing an object after
   * deletion. The transactional condition check on the event-log write remains
   * authoritative.
   */
  isProfileLive?: (guard: LiveProfileGuard) => Promise<boolean>;
  log?: Logger;
}

/** True when no guard is configured or the guarded profile row is still live. */
async function profileIsLive(deps: ProcessChangeDeps): Promise<boolean> {
  if (deps.guard === undefined || deps.isProfileLive === undefined) {
    return true;
  }
  return deps.isProfileLive(deps.guard);
}

/**
 * Best-effort cleanup of an object landed for an event that never committed.
 * A failed delete is logged and does not mask the emit failure the caller must
 * retry.
 */
async function discardLandedObject(
  store: StagedObjectStore,
  s3Key: string,
  change: FileChangeEvent,
  log: Logger,
): Promise<void> {
  try {
    await store.delete(s3Key);
  } catch (error) {
    log.error(
      `[land] failed to delete landed object for profileId=${change.profileId} itemId=${change.itemId}: ${errorLabel(error)}`,
    );
  }
}

/**
 * The adapter's ONLY Unit-2 touchpoint (6.5.1.1): fetch → gate → land → emit.
 *
 * - created/updated: pre-download filter (claim OR .pdf extension) → fetch
 *   /content → detectType lands the truth → stage() → FileStagedEvent. A
 *   claim that survives the filter but not the bytes = no put, no event, the
 *   (claim, extension, detected) triple logged as lie telemetry.
 * - deleted: FileDeletedEvent carrying the item identity, plus a sweep path
 *   only when the adapter genuinely knew one (a folder whose parent path and
 *   name both survived on the wire). No staging key is derived: the adapter
 *   does not own the key, and Unit 2 deletes the object named by its own
 *   record. The adapter never deletes S3 objects for a delete event — Unit 2
 *   acts on the event.
 * - put THEN emit: a crash between leaves an orphan object (invisible
 *   garbage) — beats an event referencing an absent object. A failed emit
 *   deletes the landed object, so only a crash leaves one.
 * - A suppressed emit (the event log already holds source+id) returns
 *   "deduped": the write did not happen, so callers must not count it as
 *   landed/deleted.
 *
 * A change that does not land logs at ERROR, even when a later walk re-evaluates
 * it: the walk advances its cursor past the item, so a missing name or a content
 * 404 would otherwise leave no ERROR line for a file that never landed. Healthy
 * outcomes stay off ERROR: a deferred walk is WARN and a completed walk is INFO.
 */
export async function processChange(
  change: FileChangeEvent,
  deps: ProcessChangeDeps,
): Promise<ProcessChangeOutcome> {
  const log = deps.log ?? consoleLogger;

  if (change.kind === "deleted") {
    if (!(await profileIsLive(deps))) {
      return "profile-deleted";
    }
    const written = await emitFileDeleted(deps.eventLog, {
      change,
      emissionId: deps.emissionId,
      ...(deps.guard === undefined ? {} : { guard: deps.guard }),
    });
    if (written === "condition-failed") {
      return "profile-deleted";
    }
    return written ? "deleted" : "deduped";
  }

  const name = change.name;
  if (name === undefined) {
    // No name, no staging key and no event name — nothing landable this walk.
    // Absence is handled, never substituted (petroglyph-j1gn.24).
    log.error(`[land] item ${change.itemId} has no name; skipping`);
    return "skipped";
  }

  if (!passesPreDownloadFilter(change)) {
    return "skipped";
  }

  const fetched = await fetchItemContent(deps.graph, change.itemId);
  if (fetched.kind === "not-found") {
    log.error(`[land] item ${change.itemId} vanished before fetch; next walk re-evaluates`);
    return "fetch-404";
  }

  const detected = detectType(fetched.bytes);
  if (detected === null) {
    // The claim passed the pre-download filter, so a user asked for this file.
    // Bytes that match no known type mean a wrong claim, a truncated download,
    // or an error page served as content. Nothing re-fetches it, so the
    // document never lands — ERROR, because silence here is lost data.
    log.error(
      `[land] lie telemetry — claim ${change.mimeType ?? "none"}, extension ${change.name}, ` +
        `detected null (${change.profileId}, item ${change.itemId}, ${fetched.bytes.byteLength} bytes)`,
    );
    return "gate-rejected";
  }

  if (!(await profileIsLive(deps))) {
    return "profile-deleted";
  }
  const { s3Key } = await landBytes(deps.store, { ...change, name }, fetched.bytes, detected);
  let written: EventLogWriteResult;
  try {
    written = await emitFileStaged(deps.eventLog, {
      change: { ...change, name },
      s3Key,
      mimeType: detected,
      emissionId: deps.emissionId,
      ...(deps.guard === undefined ? {} : { guard: deps.guard }),
    });
  } catch (error) {
    await discardLandedObject(deps.store, s3Key, change, log);
    throw error;
  }
  if (written === "condition-failed") {
    await discardLandedObject(deps.store, s3Key, change, log);
    return "profile-deleted";
  }
  return written ? "landed" : "deduped";
}
