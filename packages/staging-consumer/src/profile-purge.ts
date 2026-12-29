import {
  deriveStagingPrefix,
  S3_DELETE_BATCH_LIMIT,
  type StagedIndexStore,
  type StagedObjectStore,
  type StagedRecord,
} from "@petroglyph/staging-contracts";

/**
 * Staged rows read per page. One page becomes at most two S3 DeleteObjects
 * calls and at most forty BatchWriteItem calls of 25 rows, which keeps one
 * invocation well inside the Lambda's 60-second timeout.
 */
export const PURGE_PAGE_SIZE = 1000;

/**
 * Objects one invocation deletes before handing the rest to a continuation
 * message. One S3 DeleteObjects call deletes up to 1000 objects, so this is
 * one object batch plus the row batches that follow it. When the budget runs
 * out the worker enqueues a continuation message and returns success; the next
 * pass re-reads what rows remain.
 */
export const PURGE_OBJECT_BUDGET = 1000;

/**
 * Rows one invocation deletes per auxiliary table partition (staged changes
 * and the event log). Each pass leaves the remaining rows in place and reports
 * exhausted, so the next continuation message resumes from what is left.
 */
export const PURGE_ROW_BUDGET = 1000;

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
 * Deletes everything the staging, change-log, event-log and profile cursor
 * stores hold for one profile.
 *
 * The order is the profile's change-log partition first (change rows, the
 * `!seq` counter and the `~change#` markers), then the event-log rows for
 * `onedrive://profiles/<profileId>`, then the delta cursor row, then the staged
 * records in batches: each page's S3 objects are deleted with DeleteObjects
 * before the BatchWriteItem that removes the staged rows naming them. The
 * worker writes `purgedAt` only once this pass reports complete.
 *
 * Each mutable table step is budgeted. If a budget runs out the pass returns
 * `exhausted` without touching later steps; every delete already made is
 * permanent, so the worker enqueues a continuation and the next pass re-reads
 * what remains and converges. Deleting a missing object, a missing row and an
 * empty or absent partition are all success.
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
  let cursor: string | undefined;
  for (;;) {
    const page = await options.index.listByProfile(profileId, {
      limit: pageSize,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (page.records.length === 0) {
      return { status: "complete" };
    }

    const objectDeletes: StagedRecord[] = [];
    const rowOnlyDeletes: StagedRecord[] = [];
    let budgetHit = false;

    for (const record of page.records) {
      if (!record.s3Key.startsWith(prefix)) {
        log(
          `[profile-purge] key outside prefix for profileId=${profileId} itemId=${record.itemId}; deleting the row only`,
        );
        rowOnlyDeletes.push(record);
        continue;
      }
      if (deletedObjects + objectDeletes.length >= objectBudget) {
        budgetHit = true;
        break;
      }
      objectDeletes.push(record);
    }

    for (let start = 0; start < objectDeletes.length; start += S3_DELETE_BATCH_LIMIT) {
      const batch = objectDeletes.slice(start, start + S3_DELETE_BATCH_LIMIT);
      await options.objectStore.deleteMany(batch.map((record) => record.s3Key));
    }
    deletedObjects += objectDeletes.length;

    const rowsToDelete = [...objectDeletes, ...rowOnlyDeletes];
    if (rowsToDelete.length > 0) {
      await options.index.removeMany(
        profileId,
        rowsToDelete.map((record) => record.itemId),
      );
    }

    if (budgetHit) {
      return { status: "exhausted" };
    }
    if (page.nextCursor === undefined) {
      return { status: "complete" };
    }
    cursor = page.nextCursor;
  }
}
