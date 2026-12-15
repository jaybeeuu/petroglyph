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
 * invocation does at most two network calls per row (the row delete, then the
 * object delete), so 100 objects is about 200 calls — roughly 10 seconds at a
 * typical 50 ms per call, with headroom under the 60-second timeout. The
 * handoff is the stream's own redelivery: the record is reported as a batch
 * item failure, DynamoDB Streams delivers it again, and the next pass resumes
 * from the first row that is still there.
 */
export const PURGE_OBJECT_BUDGET = 100;

/** A purge either finished, or stopped at the budget with work left. */
export type PurgeOutcome = { readonly status: "complete" } | { readonly status: "exhausted" };

export interface ProfilePurgeOptions {
  index: StagedIndexStore;
  objectStore: StagedObjectStore;
  pageSize?: number;
  objectBudget?: number;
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
 * Deletes everything the staging domain stores for one profile.
 *
 * The design's order is change-log rows, staged rows, S3 objects, then
 * `purgedAt` on the profile. This epic branch has no change-log table, so that
 * first step has nothing to delete here; the change-log purge lands when the
 * epic is rebased onto main (owner bead filed by the reviewer). On this branch
 * the purge therefore deletes the profile's staged rows first, then the S3
 * objects those rows named, and the handler writes `purgedAt` once the outcome
 * is complete.
 *
 * Rows are collected page by page and deleted before any object is touched; the
 * keys are then deleted in the order the rows named them. Deleting a missing
 * object, a missing row and an empty page are all success, so a redelivered
 * stream record re-runs the same keyed deletes.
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
  const log = options.log ?? console.warn;
  const prefix = deriveStagingPrefix({ profileId });

  const keysToDelete: string[] = [];
  let exhausted = false;

  for await (const record of stagedRecordsForProfile(options.index, profileId, pageSize)) {
    if (!record.s3Key.startsWith(prefix)) {
      log(
        `[profile-purge] key outside prefix for profileId=${profileId} itemId=${record.itemId}; deleting the row only`,
      );
      await options.index.remove(profileId, record.itemId);
      continue;
    }
    if (keysToDelete.length >= objectBudget) {
      exhausted = true;
      break;
    }
    keysToDelete.push(record.s3Key);
    await options.index.remove(profileId, record.itemId);
  }

  for (const key of keysToDelete) {
    await options.objectStore.delete(key);
  }

  return exhausted ? { status: "exhausted" } : { status: "complete" };
}
