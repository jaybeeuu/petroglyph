import { DeleteCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import {
  PURGE_PAGE_SIZE,
  PURGE_ROW_BUDGET,
  type EventLogPurgeStore,
  type PurgeOutcome,
} from "./profile-purge.js";

/** The event-log key attributes the purge reads before deleting a row. */
const eventLogRowSchema = z.object({
  id: z.string().min(1),
});

/**
 * Deletes a profile's event-log rows by source partition. Each pass reads from
 * the start of the partition, deletes up to the limit, and reports exhausted
 * while a row remains, so the next delivery resumes on what is left.
 */
export class DynamoDBEventLogPurger implements EventLogPurgeStore {
  readonly #client: DynamoDBDocumentClient;
  readonly #tableName: string;

  constructor(options: { client: DynamoDBDocumentClient; tableName: string }) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  async deleteBySource(source: string, options: { limit?: number } = {}): Promise<PurgeOutcome> {
    const limit = options.limit ?? PURGE_ROW_BUDGET;
    let deleted = 0;

    for (;;) {
      const remaining = limit - deleted;
      const pageLimit = remaining <= 0 ? 1 : Math.min(remaining, PURGE_PAGE_SIZE);
      const result = await this.#client.send(
        new QueryCommand({
          TableName: this.#tableName,
          KeyConditionExpression: "#source = :source",
          ExpressionAttributeValues: { ":source": source },
          ProjectionExpression: "#source, #id",
          ExpressionAttributeNames: { "#source": "source", "#id": "id" },
          Limit: pageLimit,
        }),
      );
      const items = result.Items ?? [];
      if (items.length === 0) {
        return { status: "complete" };
      }
      if (remaining <= 0) {
        return { status: "exhausted" };
      }
      for (const item of items) {
        const { id } = eventLogRowSchema.parse(item);
        await this.#client.send(
          new DeleteCommand({
            TableName: this.#tableName,
            Key: { source, id },
          }),
        );
        deleted += 1;
      }
    }
  }
}
