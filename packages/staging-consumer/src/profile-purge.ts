import {
  deriveStagingPrefix,
  type StagedIndexStore,
  type StagedObjectStore,
  type StagedRecord,
} from "@petroglyph/staging-contracts";

/**
 * Staged rows read and purged per page. Fifty rows is at most fifty row
 * deletes and fifty object deletes per page, which keeps one invocation well
 * inside the Lambda's 60-second timeout.
 */
export const PURGE_PAGE_SIZE = 50;

/**
 * Objects one invocation may delete before it hands the rest back. One
 * invocation does at most two network calls per row (the object delete, then
 * the row delete), so 100 objects is about 200 calls — roughly 10 seconds at a
 * typical 50 ms per call, with headroom under the 60-second timeout. The
 * handoff is the stream's own redelivery: the record is reported as a batch
 * item failure, DynamoDB Streams delivers it again, and the next pass resumes
 * from the first row that is still there.
 */
export const PURGE_OBJECT_BUDGET = 100;

/**
 * Rows one invocation may delete per auxiliary table partition (staged changes
 * and the event log). Each pass leaves the remaining rows in place and reports
 * exhausted, so the next delivery continues from what is left.
 */
export const PURGE_ROW_BUDGET = 100;

/** A purge either finished, or stopped at a budget with work left. */
export type PurgeOutcome = { readonly status: "complete" } | { readonly status: "exhausted" };

/** The staged-changes partition remover the purge uses. */
export interface StagedChangePurgeStore {
  /** Deletes up to `limit` rows from the profile partition and reports whether rows remain. */
  purgeProfile(profileId: string, options?: { limit?: number }): Promise<PurgeOutcome>;
}

/** The event-log source partition remover the purge uses. */
export interface EventLogPurgeStore {
  /** Deletes up to `limit` rows for the source and reports whether rows remain. */
  deleteBySource(source: string, options?: { limit?: number }): Promise<PurgeOutcome>;
}

/** The delta-cursor remover the purge uses. */
export interface DeltaCursorPurgeStore {
  /** Deletes the profile's cursor row; a missing row is success. */
  delete(profileId: string): Promise<void>;
}

export interface ProfilePurgeOptions {
  index: StagedIndexStore;
  objectStore: StagedObjectStore;
  stagedChanges: StagedChangePurgeStore;
  eventLog: EventLogPurgeStore;
  deltaCursors: DeltaCursorPurgeStore;
  pageSize?: number;
  objectBudget?: number;
  rowBudget?: number;
  log?: (message: string) => void;
}

/**
 * Walks a profile's staged records page by page and hides the cursor from the
 * purge. It stops after an empty page or a page with no next cursor.
 */
async function* stagedRecordsForProfile(
  index: StagedIndexStore,
  profileId: string,
  limit: number,
): AsyncIterable<StagedRecord> {
  let cursor: string | undefined;
  for (;;) {
    const page = await index.listByProfile(profileId, {
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (page.records.length === 0) {
      return;
    }
    yield* page.records;
    if (page.nextCursor === undefined) {
      return;
    }
    cursor = page.nextCursor;
  }
}

/**
 * Deletes everything the staging, change-log, event-log and profile cursor
 * stores hold for one profile.
 *
 * The order is the profile's change-log partition first (change rows, the
 * `!seq` counter and the `~change#` markers), then the event-log rows for
 * `onedrive://profiles/<profileId>`, then the delta cursor row, then the staged
 * records one object at a time: each S3 object is deleted before the staged row
 * that names it. The handler writes `purgedAt` only once this pass reports
 * complete.
 *
 * Each mutable table step is budgeted. If a budget runs out the pass returns
 * `exhausted` without touching later steps; every delete already made is
 * permanent, so the next delivery re-reads what remains and converges. Deleting
 * a missing object, a missing row and an empty or absent partition are all
 * success.
 *
 * Keys come from the record, as every other reader takes them, and are only
 * deleted when they sit under {@link deriveStagingPrefix} for this profile: a
 * row that names another profile's object is logged with only the profileId and
 * itemId, its object is left alone, and the row is deleted anyway. The row is
 * unreachable garbage either way, and keeping it would hold the pass short of
 * zero for ever — the layout version is part of the key, so a version bump
 * alone puts every older row in this state.
 */
export async function purgeStagedStorageForProfile(
  options: ProfilePurgeOptions,
  profileId: string,
): Promise<PurgeOutcome> {
  const pageSize = options.pageSize ?? PURGE_PAGE_SIZE;
  const objectBudget = options.objectBudget ?? PURGE_OBJECT_BUDGET;
  const rowBudget = options.rowBudget ?? PURGE_ROW_BUDGET;
  const log = options.log ?? console.warn;
  const prefix = deriveStagingPrefix({ profileId });
  const eventSource = `onedrive://profiles/${profileId}`;

  const changed = await options.stagedChanges.purgeProfile(profileId, { limit: rowBudget });
  if (changed.status === "exhausted") {
    return changed;
  }

  const eventsRemoved = await options.eventLog.deleteBySource(eventSource, { limit: rowBudget });
  if (eventsRemoved.status === "exhausted") {
    return eventsRemoved;
  }

  await options.deltaCursors.delete(profileId);

  let deletedObjects = 0;
  for await (const record of stagedRecordsForProfile(options.index, profileId, pageSize)) {
    if (!record.s3Key.startsWith(prefix)) {
      log(
        `[profile-purge] key outside prefix for profileId=${profileId} itemId=${record.itemId}; deleting the row only`,
      );
      await options.index.remove(profileId, record.itemId);
      continue;
    }
    if (deletedObjects >= objectBudget) {
      return { status: "exhausted" };
    }
    await options.objectStore.delete(record.s3Key);
    deletedObjects += 1;
    await options.index.remove(profileId, record.itemId);
  }

  return { status: "complete" };
}
