import {
  scanDeletedUnpurgedProfiles,
  type ProfilePurgeState,
  type ProfileScanDocumentClient,
} from "@petroglyph/core";

/** Options for the DynamoDB-backed stuck-profile scanner. */
export interface DynamoDBStuckProfileScannerOptions {
  client: ProfileScanDocumentClient;
  tableName: string;
}

/**
 * Reads every soft-deleted profile with no `purgedAt` from `sync_profiles`.
 *
 * The table has no index on `deletedAt`, so this is a full scan: the server
 * filters the rows after reading them, and the hourly cost grows with the number
 * of profile rows. The scan is eventually consistent, so a row written moments
 * before a sweep can wait until the next one; the alarm is hourly, so that lag
 * is acceptable. If the table grows large, a sparse GSI over unpurged deletions
 * is the replacement.
 */
export class DynamoDBStuckProfileScanner {
  readonly #client: ProfileScanDocumentClient;
  readonly #tableName: string;

  constructor(options: DynamoDBStuckProfileScannerOptions) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  scanPurgeCandidates(): Promise<ProfilePurgeState[]> {
    return scanDeletedUnpurgedProfiles(this.#client, this.#tableName);
  }
}
