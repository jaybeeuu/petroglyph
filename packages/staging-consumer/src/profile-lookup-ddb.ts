import {
  queryProfilesByProfileId,
  SYNC_PROFILE_ID_INDEX_NAME,
  type ProfileIndexDocumentClient,
} from "@petroglyph/core";
import type { LiveProfileGuard } from "@petroglyph/staging-contracts";

/** Options for the DynamoDB-backed live-profile lookup. */
export interface LiveProfileLookupOptions {
  client: ProfileIndexDocumentClient;
  tableName: string;
}

/**
 * A live-profile lookup for one invocation. The table is keyed
 * `(userId, profileId)` and a staged event carries only `profileId`, so this
 * queries the profile id index, following `LastEvaluatedKey` until the
 * profile's rows are exhausted. Every item is validated before its `deletedAt`
 * decides liveness. Results are cached per profileId for the invocation, so one
 * batch touching the same profile checks once.
 *
 * An empty index result is not a deleted profile: the index is eventually
 * consistent, so a newly created row may not be visible yet. It throws so the
 * dispatch handler fails the batch item and SQS retries instead of dropping the
 * event. A row carrying `deletedAt` returns null and the event is skipped.
 */
export class LiveProfileLookup {
  readonly #client: ProfileIndexDocumentClient;
  readonly #tableName: string;
  readonly #cache = new Map<string, Promise<LiveProfileGuard | null>>();

  constructor(options: LiveProfileLookupOptions) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  find(profileId: string): Promise<LiveProfileGuard | null> {
    const cached = this.#cache.get(profileId);
    if (cached !== undefined) {
      return cached;
    }
    const pending = this.#lookup(profileId);
    this.#cache.set(profileId, pending);
    return pending;
  }

  async #lookup(profileId: string): Promise<LiveProfileGuard | null> {
    const rows = await queryProfilesByProfileId(this.#client, this.#tableName, profileId);

    if (rows.length === 0) {
      throw new Error(`profile ${profileId} is not indexed by ${SYNC_PROFILE_ID_INDEX_NAME} yet`);
    }
    if (rows.some((row) => row.deletedAt !== undefined)) {
      return null;
    }
    const live = rows[0];
    if (live === undefined) {
      return null;
    }
    return { tableName: this.#tableName, userId: live.userId, profileId: live.profileId };
  }
}
