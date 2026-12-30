import { describe, expect, it, vi } from "vitest";
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { DynamoDBStagedIndexStore, type StagedIndexDocumentClient } from "./index-store-ddb.js";
import type { StagedRecord } from "./record.js";
import { arrayProperty, inputAt, recordProperty } from "./test-support.js";

function createRecord(overrides: Partial<StagedRecord> = {}): StagedRecord {
  return {
    profileId: "p1",
    subscriptionId: "subscription-1",
    itemId: "item-1",
    s3Key: "staging/v1/p1/notes/a.pdf",
    relativePath: "notes",
    name: "a.pdf",
    source: "onedrive",
    mimeType: "application/pdf",
    status: "staged",
    createdAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

/**
 * The row the release before `subscriptionId` shipped wrote: that attribute is
 * absent, and every row already in the table looks like this.
 */
function previousReleaseRow(): { [key: string]: unknown } {
  return {
    profileId: "p1",
    itemId: "item-1",
    s3Key: "staging/v1/p1/notes/a.pdf",
    relativePath: "notes",
    name: "a.pdf",
    source: "onedrive",
    mimeType: "application/pdf",
    status: "staged",
    createdAt: "2026-09-01T00:00:00.000Z",
  };
}

describe("DynamoDBStagedIndexStore", () => {
  const options = { tableName: "petroglyph-file-records" };

  it("upserts the record under the composite {profileId, itemId} key", async () => {
    const send = vi.fn<StagedIndexDocumentClient["send"]>().mockResolvedValue({});
    const store = new DynamoDBStagedIndexStore({
      ...options,
      client: { send },
    });

    await store.upsert(createRecord());

    expect(inputAt(send, 0)).toMatchObject({
      Item: {
        profileId: "p1",
        itemId: "item-1",
        s3Key: "staging/v1/p1/notes/a.pdf",
        status: "staged",
      },
    });
  });

  it("commits a guarded upsert only while the profile row is live", async () => {
    const send = vi.fn<StagedIndexDocumentClient["send"]>().mockResolvedValue({});
    const store = new DynamoDBStagedIndexStore({
      ...options,
      client: { send },
    });

    await store.upsert(createRecord(), {
      tableName: "sync-profiles",
      userId: "user-1",
      profileId: "p1",
    });

    expect(inputAt(send, 0)).toMatchObject({
      TransactItems: [
        {
          ConditionCheck: {
            TableName: "sync-profiles",
            Key: { userId: "user-1", profileId: "p1" },
            ConditionExpression: "attribute_exists(userId) AND attribute_not_exists(deletedAt)",
          },
        },
        {
          Put: {
            TableName: "petroglyph-file-records",
            Item: { profileId: "p1", itemId: "item-1" },
          },
        },
      ],
    });
  });

  it("writes nothing for a guarded upsert when the profile was deleted first", async () => {
    const send = vi.fn<StagedIndexDocumentClient["send"]>().mockRejectedValueOnce(
      new TransactionCanceledException({
        message: "Transaction cancelled",
        $metadata: {},
        CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
      }),
    );
    const store = new DynamoDBStagedIndexStore({
      ...options,
      client: { send },
    });

    await expect(
      store.upsert(createRecord(), {
        tableName: "sync-profiles",
        userId: "user-1",
        profileId: "p1",
      }),
    ).resolves.toBeUndefined();
  });

  it("reads a record back keyed by profileId+itemId, null when absent", async () => {
    const record = createRecord();
    const send = vi
      .fn<StagedIndexDocumentClient["send"]>()
      .mockResolvedValueOnce({ Item: record })
      .mockResolvedValueOnce({});
    const store = new DynamoDBStagedIndexStore({
      ...options,
      client: { send },
    });

    await expect(store.get("p1", "item-1")).resolves.toEqual(record);
    await expect(store.get("p1", "missing")).resolves.toBeNull();
    expect(inputAt(send, 0)).toMatchObject({
      TableName: "petroglyph-file-records",
      Key: { profileId: "p1", itemId: "item-1" },
    });
  });

  it("reads a row the previous release wrote without a subscriptionId", async () => {
    const send = vi
      .fn<StagedIndexDocumentClient["send"]>()
      .mockResolvedValue({ Item: previousReleaseRow() });
    const store = new DynamoDBStagedIndexStore({
      ...options,
      client: { send },
    });

    await expect(store.get("p1", "item-1")).resolves.toMatchObject({
      itemId: "item-1",
      subscriptionId: "p1",
    });
  });

  it("lists a row the previous release wrote without a subscriptionId", async () => {
    const send = vi
      .fn<StagedIndexDocumentClient["send"]>()
      .mockResolvedValue({ Items: [previousReleaseRow()] });
    const store = new DynamoDBStagedIndexStore({
      ...options,
      client: { send },
    });

    await expect(store.listUnderPath("p1", "notes")).resolves.toMatchObject([
      { itemId: "item-1", subscriptionId: "p1" },
    ]);
  });

  it("reads back a record stored before the version field existed", async () => {
    // A row written by a producer that never knew the field must not break the
    // read: the version is optional, so the feed keeps serving the item.
    const stored = previousReleaseRow();
    const client: StagedIndexDocumentClient = {
      send() {
        return Promise.resolve({ Item: stored });
      },
    };
    const store = new DynamoDBStagedIndexStore({ ...options, client });

    const result = await store.get("p1", "item-1");
    expect(result).toMatchObject({ itemId: "item-1", subscriptionId: "p1" });
    expect(result).not.toHaveProperty("eTag");
  });

  it("removes a record idempotently", async () => {
    const send = vi.fn<StagedIndexDocumentClient["send"]>().mockResolvedValue({});
    const store = new DynamoDBStagedIndexStore({
      ...options,
      client: { send },
    });

    await store.remove("p1", "item-1");

    expect(inputAt(send, 0)).toMatchObject({
      TableName: "petroglyph-file-records",
      Key: { profileId: "p1", itemId: "item-1" },
    });
  });

  it("removes many records in BatchWriteItem calls of at most 25 keys", async () => {
    const send = vi.fn<StagedIndexDocumentClient["send"]>().mockResolvedValue({});
    const store = new DynamoDBStagedIndexStore({
      ...options,
      client: { send },
    });
    const itemIds = Array.from({ length: 26 }, (_, index) => `item-${String(index + 1)}`);

    await store.removeMany("p1", itemIds);

    expect(send).toHaveBeenCalledTimes(2);
    const firstRequests = arrayProperty(
      recordProperty(inputAt(send, 0), "RequestItems"),
      "petroglyph-file-records",
    );
    const secondRequests = arrayProperty(
      recordProperty(inputAt(send, 1), "RequestItems"),
      "petroglyph-file-records",
    );
    expect(firstRequests).toHaveLength(25);
    expect(secondRequests).toHaveLength(1);
    expect(firstRequests[0]).toMatchObject({
      DeleteRequest: { Key: { profileId: "p1", itemId: "item-1" } },
    });
  });

  it("lists a profile with a strongly consistent query", async () => {
    const record = createRecord();
    const send = vi.fn<StagedIndexDocumentClient["send"]>().mockResolvedValue({ Items: [record] });
    const store = new DynamoDBStagedIndexStore({
      ...options,
      client: { send },
    });

    const result = await store.listByProfile("p1", { limit: 10, cursor: "item-1" });

    expect(inputAt(send, 0)).toMatchObject({
      TableName: "petroglyph-file-records",
      KeyConditionExpression: "profileId = :profileId",
      ExpressionAttributeValues: { ":profileId": "p1" },
      Limit: 10,
      ConsistentRead: true,
      ExclusiveStartKey: { profileId: "p1", itemId: "item-1" },
    });
    expect(result).toEqual({ records: [record] });
  });

  it("lists records under a path and removes them in one sweep", async () => {
    const send = vi.fn<StagedIndexDocumentClient["send"]>().mockResolvedValue({});
    const store = new DynamoDBStagedIndexStore({
      ...options,
      client: { send },
    });

    await store.listUnderPath("p1", "notes/sub");
    await store.removeUnderPath("p1", "notes/sub");

    const listInput = inputAt(send, 0);
    expect(listInput["FilterExpression"]).toContain("#rel");
    expect(listInput["FilterExpression"]).toContain("begins_with");
    expect(inputAt(send, 1)["TableName"]).toBe("petroglyph-file-records");
  });
});
