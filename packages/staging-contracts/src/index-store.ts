import type { LiveProfileGuard } from "./profile-guard.js";
import type { StagedRecord } from "./record.js";

/** One page of a profile's staged records, ordered by itemId. */
export interface ListByProfileOptions {
  limit?: number;
  /** The last itemId of the previous page. */
  cursor?: string;
}

/**
 * Index mechanics over staged records. Idempotent by design: upsert is a
 * blind write (same {profileId, itemId} → same record), removes are no-ops
 * when the record is absent.
 */
export interface StagedIndexStore {
  /**
   * Blind write under {profileId, itemId}. With a guard, the write commits only
   * while that profile row is still live and is a no-op after a soft delete.
   */
  upsert(record: StagedRecord, guard?: LiveProfileGuard): Promise<void>;
  get(profileId: string, itemId: string): Promise<StagedRecord | null>;
  remove(profileId: string, itemId: string): Promise<void>;
  /**
   * Removes the named staged rows in DynamoDB batches of at most 25, retrying
   * `UnprocessedItems`. Absent rows are success.
   */
  removeMany(profileId: string, itemIds: readonly string[]): Promise<void>;
  /**
   * Records whose relativePath is exactly `path` or nested under it — the
   * folder-delete sweep's read set.
   */
  listUnderPath(profileId: string, path: string): Promise<StagedRecord[]>;
  removeUnderPath(profileId: string, path: string): Promise<void>;
  /**
   * One page of a profile's staged records, ordered by itemId, for the profile
   * purge. `cursor` is the last itemId of the previous page.
   */
  listByProfile(
    profileId: string,
    options?: ListByProfileOptions,
  ): Promise<{ records: StagedRecord[]; nextCursor?: string }>;
}
