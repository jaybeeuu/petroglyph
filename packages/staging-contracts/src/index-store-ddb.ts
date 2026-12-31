import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  type BatchWriteCommand,
  type BatchWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { batchDeleteItems } from "./batch-delete-ddb.js";
import {
  CONDITIONAL_CHECK_FAILED,
  LIVE_PROFILE_CONDITION,
  transactionCancellationCode,
  type LiveProfileGuard,
} from "./profile-guard.js";
import { stagedRecordSchema, type StagedRecord } from "./record.js";
import type { ListByProfileOptions, StagedIndexStore } from "./index-store.js";

/**
 * DDB-backed index over staged records: hash {profileId, itemId}, records
 * only after FileStaged applies; removes are idempotent. There is no feed
 * query here: the change ORDER a client reads lives in the change log
 * (`DynamoDBStagedChangeLog`), never in this key.
 *
 * The class names the transport (DynamoDB); the `StagedIndexStore` interface
 * stays the consumer-facing capability, so consumers keep injecting it and
 * tests keep substituting fakes.
 */
/** The narrow slice of DynamoDBDocumentClient the index store uses. */
export interface StagedIndexDocumentClient {
  send(
    command:
      | BatchWriteCommand
      | GetCommand
      | PutCommand
      | DeleteCommand
      | QueryCommand
      | ScanCommand
      | TransactWriteCommand,
  ): Promise<{
    Item?: { [key: string]: unknown };
    Items?: { [key: string]: unknown }[];
    LastEvaluatedKey?: { [key: string]: unknown };
    UnprocessedItems?: NonNullable<BatchWriteCommandInput["RequestItems"]> | undefined;
  }>;
}

export class DynamoDBStagedIndexStore implements StagedIndexStore {
  readonly #client: StagedIndexDocumentClient;
  readonly #tableName: string;

  constructor(options: { client: StagedIndexDocumentClient; tableName: string }) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  async upsert(record: StagedRecord, guard?: LiveProfileGuard): Promise<void> {
    if (guard === undefined) {
      await this.#client.send(
        new PutCommand({
          TableName: this.#tableName,
          Item: record,
        }),
      );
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
            {
              Put: {
                TableName: this.#tableName,
                Item: record,
              },
            },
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

  async get(profileId: string, itemId: string): Promise<StagedRecord | null> {
    const result = await this.#client.send(
      new GetCommand({
        TableName: this.#tableName,
        Key: { profileId, itemId },
      }),
    );
    if (result.Item === undefined) {
      return null;
    }
    return stagedRecordSchema.parse(result.Item);
  }

  async remove(profileId: string, itemId: string): Promise<void> {
    await this.#client.send(
      new DeleteCommand({
        TableName: this.#tableName,
        Key: { profileId, itemId },
      }),
    );
  }

  async removeMany(profileId: string, itemIds: readonly string[]): Promise<void> {
    await batchDeleteItems(
      this.#client,
      this.#tableName,
      itemIds.map((itemId) => ({ profileId, itemId })),
    );
  }

  async listByProfile(
    profileId: string,
    options: ListByProfileOptions = {},
  ): Promise<{ records: StagedRecord[]; nextCursor?: string }> {
    const result = await this.#client.send(
      new QueryCommand({
        TableName: this.#tableName,
        KeyConditionExpression: "profileId = :profileId",
        ExpressionAttributeValues: { ":profileId": profileId },
        Limit: options.limit ?? 1000,
        ConsistentRead: true,
        ...(options.cursor === undefined
          ? {}
          : { ExclusiveStartKey: { profileId, itemId: options.cursor } }),
      }),
    );
    const records = (result.Items ?? []).map((item) => stagedRecordSchema.parse(item));
    const last = records.at(-1);
    const nextCursor =
      result.LastEvaluatedKey !== undefined && last !== undefined ? last.itemId : undefined;
    return {
      records,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  }

  async listUnderPath(profileId: string, path: string): Promise<StagedRecord[]> {
    const result = await this.#client.send(
      new ScanCommand({
        TableName: this.#tableName,
        FilterExpression:
          "profileId = :profileId AND (#rel = :path OR begins_with(#rel, :pathSlash))",
        ExpressionAttributeNames: { "#rel": "relativePath" },
        ExpressionAttributeValues: {
          ":profileId": profileId,
          ":path": path,
          ":pathSlash": `${path}/`,
        },
      }),
    );
    return (result.Items ?? []).map((item) => stagedRecordSchema.parse(item));
  }

  async removeUnderPath(profileId: string, path: string): Promise<void> {
    const under = await this.listUnderPath(profileId, path);
    for (const record of under) {
      await this.#client.send(
        new DeleteCommand({
          TableName: this.#tableName,
          Key: { profileId: record.profileId, itemId: record.itemId },
        }),
      );
    }
  }
}
