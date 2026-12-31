import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { BatchWriteCommand, BatchWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import { batchDeleteItems } from "@petroglyph/staging-contracts";
import { z } from "zod";
import type { EventLogPurgeStore, PurgeOutcome } from "./profile-purge.js";

/** Event-log rows one purge query page reads. */
const EVENT_LOG_PURGE_PAGE_SIZE = 1000;

/**
 * Event-log rows one invocation deletes before reporting exhausted and letting
 * the worker hand off a continuation message.
 */
const EVENT_LOG_PURGE_ROW_BUDGET = 1000;

/** The event-log key attributes the purge reads before deleting a row. */
const eventLogRowSchema = z.object({
  id: z.string().min(1),
});

/** The narrow slice of DynamoDBDocumentClient the event-log purge uses. */
export interface EventLogPurgeDocumentClient {
  send(command: QueryCommand | BatchWriteCommand): Promise<{
    Items?: { [key: string]: unknown }[];
    UnprocessedItems?: NonNullable<BatchWriteCommandInput["RequestItems"]> | undefined;
  }>;
}

/**
 * Deletes a profile's event-log rows by source partition. Each pass reads from
 * the start of the partition, deletes up to the limit in DynamoDB batches of
 * at most 25, and reports exhausted while a row remains, so the next pass
 * resumes on what is left.
 */
export class DynamoDBEventLogPurger implements EventLogPurgeStore {
  readonly #client: EventLogPurgeDocumentClient;
  readonly #tableName: string;

  constructor(options: { client: EventLogPurgeDocumentClient; tableName: string }) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  async deleteBySource(source: string, options: { limit?: number } = {}): Promise<PurgeOutcome> {
    const limit = options.limit ?? EVENT_LOG_PURGE_ROW_BUDGET;
    let deleted = 0;

    for (;;) {
      const remaining = limit - deleted;
      const pageLimit = remaining <= 0 ? 1 : Math.min(remaining, EVENT_LOG_PURGE_PAGE_SIZE);
      const result = await this.#client.send(
        new QueryCommand({
          TableName: this.#tableName,
          KeyConditionExpression: "#source = :source",
          ExpressionAttributeValues: { ":source": source },
          ProjectionExpression: "#source, #id",
          ExpressionAttributeNames: { "#source": "source", "#id": "id" },
          Limit: pageLimit,
          ConsistentRead: true,
        }),
      );
      const items = result.Items ?? [];
      if (items.length === 0) {
        return { status: "complete" };
      }
      if (remaining <= 0) {
        return { status: "exhausted" };
      }
      const rows = items.map((item) => ({ source, id: eventLogRowSchema.parse(item).id }));
      await batchDeleteItems(this.#client, this.#tableName, rows);
      deleted += rows.length;
    }
  }
}
