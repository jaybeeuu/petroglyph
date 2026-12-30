import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { CreateTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDBStagedIndexStore } from "./index-store-ddb.js";
import type { StagedRecord } from "./record.js";

const STAGED_RECORDS_TABLE = "staged-records-index-int";

function requireCursor(value: string | undefined): string {
  if (value === undefined) {
    throw new Error("expected a next cursor");
  }
  return value;
}

function createRecord(profileId: string, itemId: string): StagedRecord {
  return {
    profileId,
    subscriptionId: profileId,
    itemId,
    s3Key: `staging/v1/${profileId}/notes/${itemId}.pdf`,
    relativePath: "notes",
    name: `${itemId}.pdf`,
    source: "onedrive",
    mimeType: "application/pdf",
    status: "staged",
    createdAt: "2026-09-01T00:00:00.000Z",
  };
}

describe("DynamoDBStagedIndexStore.listByProfile against LocalStack", () => {
  let container: StartedTestContainer | undefined;
  let store: DynamoDBStagedIndexStore;

  beforeAll(async () => {
    container = await new GenericContainer("localstack/localstack:3.8.1")
      .withExposedPorts(4566)
      .withEnvironment({
        SERVICES: "dynamodb",
        AWS_ACCESS_KEY_ID: "test",
        AWS_SECRET_ACCESS_KEY: "test",
        AWS_DEFAULT_REGION: "eu-west-2",
      })
      .withWaitStrategy(Wait.forLogMessage(/Ready\./))
      .withStartupTimeout(120_000)
      .start();

    const endpoint = `http://localhost:${container.getMappedPort(4566)}`;
    const rawClient = new DynamoDBClient({
      region: "eu-west-2",
      endpoint,
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
    });
    await rawClient.send(
      new CreateTableCommand({
        TableName: STAGED_RECORDS_TABLE,
        KeySchema: [
          { AttributeName: "profileId", KeyType: "HASH" },
          { AttributeName: "itemId", KeyType: "RANGE" },
        ],
        AttributeDefinitions: [
          { AttributeName: "profileId", AttributeType: "S" },
          { AttributeName: "itemId", AttributeType: "S" },
        ],
        BillingMode: "PAY_PER_REQUEST",
      }),
    );
    store = new DynamoDBStagedIndexStore({
      client: DynamoDBDocumentClient.from(rawClient),
      tableName: STAGED_RECORDS_TABLE,
    });
  }, 180_000);

  afterAll(async () => {
    await container?.stop();
  }, 30_000);

  it("pages a profile's records by itemId without gaps or repeats and ends without a cursor", async () => {
    for (const itemId of ["item-c", "item-a", "item-e", "item-b", "item-d"]) {
      await store.upsert(createRecord("p-pages", itemId));
    }
    await store.upsert(createRecord("p-other", "item-a"));

    const first = await store.listByProfile("p-pages", { limit: 2 });
    expect(first.records.map((record) => record.itemId)).toEqual(["item-a", "item-b"]);
    expect(first.nextCursor).toBe("item-b");

    const second = await store.listByProfile("p-pages", {
      cursor: requireCursor(first.nextCursor),
      limit: 2,
    });
    expect(second.records.map((record) => record.itemId)).toEqual(["item-c", "item-d"]);
    expect(second.nextCursor).toBe("item-d");

    const third = await store.listByProfile("p-pages", {
      cursor: requireCursor(second.nextCursor),
      limit: 2,
    });
    expect(third.records.map((record) => record.itemId)).toEqual(["item-e"]);
    expect(third.nextCursor).toBeUndefined();
  }, 30_000);

  it("continues after the first page is deleted without skipping the remaining rows", async () => {
    for (const itemId of ["item-p", "item-q", "item-r"]) {
      await store.upsert(createRecord("p-delete-page", itemId));
    }

    const first = await store.listByProfile("p-delete-page", { limit: 2 });
    expect(first.records.map((record) => record.itemId)).toEqual(["item-p", "item-q"]);
    await store.removeMany("p-delete-page", ["item-p", "item-q"]);

    const second = await store.listByProfile("p-delete-page", {
      cursor: requireCursor(first.nextCursor),
      limit: 2,
    });
    expect(second.records.map((record) => record.itemId)).toEqual(["item-r"]);
    expect(second.nextCursor).toBeUndefined();
  }, 30_000);
});
