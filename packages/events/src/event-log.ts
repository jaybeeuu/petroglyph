import {
  PutCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import type { CloudEvent } from "./cloud-event.js";

/** The profile row a guarded event-log write must still find live. */
export interface EventLogProfileGuard {
  readonly tableName: string;
  readonly userId: string;
  readonly profileId: string;
}

/**
 * True when written, false when source+id already exists, or `profile-deleted`
 * when the guard found the profile row deleted or missing.
 */
export type EventLogWriteResult = boolean | "profile-deleted";

const LIVE_PROFILE_CONDITION = "attribute_exists(userId) AND attribute_not_exists(deletedAt)";

/** The cancellation code DynamoDB reported for the transaction item at `index`. */
function transactionCancellationCode(error: unknown, index: number): string | undefined {
  if (!(error instanceof Error) || error.name !== "TransactionCanceledException") {
    return undefined;
  }
  const reasons = (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
  return reasons?.[index]?.Code;
}

/**
 * The registry's DDB transport (Q8): one CE document per row, keyed on
 * `source`+`id` with a put-if-absent condition — dedupe enforced at write,
 * centrally. DDB Streams pushes the row to consumers (6.5.2.2 forwarder).
 */
export interface EventLogWriter {
  putIfAbsent(
    document: CloudEvent<unknown>,
    guard?: EventLogProfileGuard,
  ): Promise<EventLogWriteResult>;
}

export class DynamoDBEventLogWriter implements EventLogWriter {
  readonly #client: DynamoDBDocumentClient;
  readonly #tableName: string;

  constructor(options: { client: DynamoDBDocumentClient; tableName: string }) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  async putIfAbsent(
    document: CloudEvent<unknown>,
    guard?: EventLogProfileGuard,
  ): Promise<EventLogWriteResult> {
    const put = {
      TableName: this.#tableName,
      Item: {
        source: document.source,
        id: document.id,
        doc: JSON.stringify(document),
      },
      ConditionExpression: "attribute_not_exists(#source) AND attribute_not_exists(#id)",
      ExpressionAttributeNames: { "#source": "source", "#id": "id" },
    };

    if (guard === undefined) {
      try {
        await this.#client.send(new PutCommand(put));
        return true;
      } catch (error) {
        if ((error as { name?: unknown }).name === "ConditionalCheckFailedException") {
          return false;
        }
        throw error;
      }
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
            { Put: put },
          ],
        }),
      );
      return true;
    } catch (error) {
      if (transactionCancellationCode(error, 0) === "ConditionalCheckFailed") {
        return "profile-deleted";
      }
      if (transactionCancellationCode(error, 1) === "ConditionalCheckFailed") {
        return false;
      }
      throw error;
    }
  }
}
