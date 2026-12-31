import { GetCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalCheckFailure } from "@petroglyph/core";
import {
  CONDITIONAL_CHECK_FAILED,
  LIVE_PROFILE_CONDITION,
  transactionCancellationCode,
  type LiveProfileGuard,
} from "@petroglyph/staging-contracts";
import { z } from "zod";
import type { DeltaCursor, DeltaCursorStore } from "./delta-cursor-store.js";

const deltaCursorSchema = z.object({
  deltaLink: z.string().min(1),
  updatedAt: z.string().min(1),
});

/** The narrow slice of the document client the cursor store uses. */
export interface DeltaCursorDocumentClient {
  send(command: GetCommand | UpdateCommand | TransactWriteCommand): Promise<{
    Item?: { [key: string]: unknown };
  }>;
}

export interface DynamoDBDeltaCursorStoreOptions {
  client: DeltaCursorDocumentClient;
  tableName: string;
}

export class DynamoDBDeltaCursorStore implements DeltaCursorStore {
  readonly #client: DeltaCursorDocumentClient;
  readonly #tableName: string;

  constructor(options: DynamoDBDeltaCursorStoreOptions) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  async read(profileId: string): Promise<DeltaCursor | null> {
    const result = await this.#client.send(
      new GetCommand({
        TableName: this.#tableName,
        Key: { profileId },
      }),
    );
    const item = result.Item;
    if (item === undefined) {
      return null;
    }
    // A row left by the retired legacy sync worker can carry a bare
    // `deltaToken` under the same profile key. That row carries no deltaLink, so
    // it holds no cursor: the walk re-enumerates from scratch and overwrites it
    // with a real one. A deltaLink that is present but malformed is a corrupted
    // cursor and still fails loudly below.
    if (item["deltaLink"] === undefined) {
      return null;
    }
    return deltaCursorSchema.parse(item);
  }

  async write(profileId: string, cursor: DeltaCursor, guard?: LiveProfileGuard): Promise<void> {
    const update = {
      TableName: this.#tableName,
      Key: { profileId },
      UpdateExpression: "SET deltaLink = :deltaLink, updatedAt = :updatedAt",
      ExpressionAttributeValues: {
        ":deltaLink": cursor.deltaLink,
        ":updatedAt": cursor.updatedAt,
      },
    };
    if (guard === undefined) {
      await this.#client.send(new UpdateCommand(update));
      return;
    }
    try {
      await this.#client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: guard.tableName,
                Key: { userId: guard.userId, profileId: guard.profileId },
                ConditionExpression: LIVE_PROFILE_CONDITION,
              },
            },
            { Update: update },
          ],
        }),
      );
    } catch (error) {
      if (transactionCancellationCode(error, 0) === CONDITIONAL_CHECK_FAILED) {
        return;
      }
      throw error;
    }
  }

  async clear(profileId: string, guard?: LiveProfileGuard): Promise<void> {
    const update = {
      TableName: this.#tableName,
      Key: { profileId },
      // Remove only the adapter's deltaLink and refresh updatedAt. A row left
      // by the retired legacy sync worker may still carry a `deltaToken`
      // attribute; it is not a cursor and is left untouched.
      UpdateExpression: "REMOVE deltaLink SET updatedAt = :updatedAt",
      ConditionExpression: "attribute_exists(profileId)",
      ExpressionAttributeValues: {
        ":updatedAt": new Date().toISOString(),
      },
    };
    if (guard === undefined) {
      try {
        await this.#client.send(new UpdateCommand(update));
      } catch (error) {
        if (isConditionalCheckFailure(error)) {
          return;
        }
        throw error;
      }
      return;
    }
    try {
      await this.#client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: guard.tableName,
                Key: { userId: guard.userId, profileId: guard.profileId },
                ConditionExpression: LIVE_PROFILE_CONDITION,
              },
            },
            { Update: update },
          ],
        }),
      );
    } catch (error) {
      if (
        transactionCancellationCode(error, 0) === CONDITIONAL_CHECK_FAILED ||
        transactionCancellationCode(error, 1) === CONDITIONAL_CHECK_FAILED
      ) {
        return;
      }
      throw error;
    }
  }
}
