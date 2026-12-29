import { PutCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { CloudEvent } from "./cloud-event.js";
import { CONDITIONAL_CHECK_FAILED, transactionCancellationCode } from "./dynamo-condition.js";

/**
 * A DynamoDB ConditionCheck supplied by the caller to guard the write. The
 * condition runs in the same transaction as the put, so a failed condition
 * rejects the write instead of leaving an unguarded row behind.
 */
export interface ConditionCheckDescriptor {
  readonly tableName: string;
  readonly key: { readonly [attribute: string]: unknown };
  readonly conditionExpression: string;
}

/**
 * True when written, false when source+id already exists, or `condition-failed`
 * when the supplied condition check did not hold.
 */
export type EventLogWriteResult = boolean | "condition-failed";

/** The narrow slice of DynamoDBDocumentClient the event log uses. */
export interface EventLogDocumentClient {
  send(command: PutCommand | TransactWriteCommand): Promise<unknown>;
}

/**
 * The registry's DDB transport (Q8): one CE document per row, keyed on
 * `source`+`id` with a put-if-absent condition — dedupe enforced at write,
 * centrally. DDB Streams pushes the row to consumers (6.5.2.2 forwarder).
 */
export interface EventLogWriter {
  putIfAbsent(
    document: CloudEvent<unknown>,
    conditionCheck?: ConditionCheckDescriptor,
  ): Promise<EventLogWriteResult>;
}

export class DynamoDBEventLogWriter implements EventLogWriter {
  readonly #client: EventLogDocumentClient;
  readonly #tableName: string;

  constructor(options: { client: EventLogDocumentClient; tableName: string }) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  async putIfAbsent(
    document: CloudEvent<unknown>,
    conditionCheck?: ConditionCheckDescriptor,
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

    if (conditionCheck === undefined) {
      try {
        await this.#client.send(new PutCommand(put));
        return true;
      } catch (error) {
        if (error instanceof Error && error.name === "ConditionalCheckFailedException") {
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
                TableName: conditionCheck.tableName,
                Key: conditionCheck.key,
                ConditionExpression: conditionCheck.conditionExpression,
              },
            },
            { Put: put },
          ],
        }),
      );
      return true;
    } catch (error) {
      if (transactionCancellationCode(error, 0) === CONDITIONAL_CHECK_FAILED) {
        return "condition-failed";
      }
      if (transactionCancellationCode(error, 1) === CONDITIONAL_CHECK_FAILED) {
        return false;
      }
      throw error;
    }
  }
}
