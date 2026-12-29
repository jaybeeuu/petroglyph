import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { batchDeleteItems } from "@petroglyph/staging-contracts";
import type { DeltaCursorPurgeStore } from "./profile-purge.js";

/** Deletes the profile's single delta-cursor row; a missing row is success. */
export class DynamoDBDeltaCursorPurger implements DeltaCursorPurgeStore {
  readonly #client: DynamoDBDocumentClient;
  readonly #tableName: string;

  constructor(options: { client: DynamoDBDocumentClient; tableName: string }) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  async delete(profileId: string): Promise<void> {
    await batchDeleteItems(this.#client, this.#tableName, [{ profileId }]);
  }
}
