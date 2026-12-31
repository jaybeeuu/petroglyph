import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { CreateTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { DynamoDBEventLogWriter, type CloudEvent } from "@petroglyph/events";
import {
  DynamoDBStagedChangeLog,
  DynamoDBStagedIndexStore,
  S3StagedObjectStore,
  type StagedChangeInput,
  type StagedRecord,
} from "@petroglyph/staging-contracts";
import { DynamoDBDeltaCursorPurger } from "./delta-cursor-purge-ddb.js";
import { DynamoDBEventLogPurger } from "./event-log-purge-ddb.js";
import { purgeStagedStorageForProfile } from "./profile-purge.js";

const REGION = "eu-west-2";
const CREDENTIALS = { accessKeyId: "test", secretAccessKey: "test" };
const STAGED_RECORDS_TABLE = "staged-records-purge-int";
const STAGED_CHANGES_TABLE = "staged-changes-purge-int";
const EVENT_LOG_TABLE = "event-log-purge-int";
const DELTA_TOKENS_TABLE = "delta-tokens-purge-int";
const STAGED_PDFS_BUCKET = "petroglyph-staged-pdfs-purge-int";
const PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\n%%EOF");

function createStagedRecord(
  overrides: Partial<StagedRecord> & { profileId: string; itemId: string; s3Key: string },
): StagedRecord {
  return {
    subscriptionId: overrides.profileId,
    relativePath: "notes",
    name: `${overrides.itemId}.pdf`,
    source: "onedrive",
    mimeType: "application/pdf",
    status: "staged",
    createdAt: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function createStagedChange(profileId: string, itemId: string): StagedChangeInput {
  return {
    profileId,
    subscriptionId: profileId,
    changeId: `${profileId}:${itemId}:stage:etag-1`,
    itemId,
    kind: "stage",
    relativePath: "notes",
    name: `${itemId}.pdf`,
    mimeType: "application/pdf",
    s3Key: `staging/v1/${profileId}/notes/${itemId}.pdf`,
    recordedAt: "2026-09-01T00:00:00.000Z",
  };
}

function createEventLogDocument(source: string, id: string): CloudEvent<unknown> {
  return {
    specversion: "1.0",
    id,
    source,
    type: "petroglyph.file.staged",
    time: "2026-09-01T00:00:00.000Z",
    datacontenttype: "application/json",
    dataschema: "https://schemas.petroglyph.dev/file-staged/v1.json",
    subject: `files/${id}`,
    data: { itemId: id },
  };
}

describe("profile purge against LocalStack staged_records, staged_changes, event_log, delta_tokens and S3", () => {
  let container: StartedTestContainer | undefined;
  let documentClient: DynamoDBDocumentClient;
  let index: DynamoDBStagedIndexStore;
  let objectStore: S3StagedObjectStore;
  let changeLog: DynamoDBStagedChangeLog;
  let eventLogWriter: DynamoDBEventLogWriter;
  let eventLog: DynamoDBEventLogPurger;
  let deltaCursors: DynamoDBDeltaCursorPurger;

  beforeAll(async () => {
    container = await new GenericContainer("localstack/localstack:3.8.1")
      .withExposedPorts(4566)
      .withEnvironment({
        SERVICES: "dynamodb,s3",
        AWS_ACCESS_KEY_ID: CREDENTIALS.accessKeyId,
        AWS_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey,
        AWS_DEFAULT_REGION: REGION,
      })
      .withWaitStrategy(Wait.forLogMessage(/Ready\./))
      .withStartupTimeout(120_000)
      .start();

    const endpoint = `http://localhost:${container.getMappedPort(4566)}`;
    const dynamo = new DynamoDBClient({ region: REGION, endpoint, credentials: CREDENTIALS });

    await dynamo.send(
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
    await dynamo.send(
      new CreateTableCommand({
        TableName: STAGED_CHANGES_TABLE,
        KeySchema: [
          { AttributeName: "profileId", KeyType: "HASH" },
          { AttributeName: "seq", KeyType: "RANGE" },
        ],
        AttributeDefinitions: [
          { AttributeName: "profileId", AttributeType: "S" },
          { AttributeName: "seq", AttributeType: "S" },
        ],
        BillingMode: "PAY_PER_REQUEST",
      }),
    );
    await dynamo.send(
      new CreateTableCommand({
        TableName: EVENT_LOG_TABLE,
        KeySchema: [
          { AttributeName: "source", KeyType: "HASH" },
          { AttributeName: "id", KeyType: "RANGE" },
        ],
        AttributeDefinitions: [
          { AttributeName: "source", AttributeType: "S" },
          { AttributeName: "id", AttributeType: "S" },
        ],
        BillingMode: "PAY_PER_REQUEST",
      }),
    );
    await dynamo.send(
      new CreateTableCommand({
        TableName: DELTA_TOKENS_TABLE,
        KeySchema: [{ AttributeName: "profileId", KeyType: "HASH" }],
        AttributeDefinitions: [{ AttributeName: "profileId", AttributeType: "S" }],
        BillingMode: "PAY_PER_REQUEST",
      }),
    );

    const s3 = new S3Client({
      region: REGION,
      endpoint,
      forcePathStyle: true,
      credentials: CREDENTIALS,
    });
    await s3.send(new CreateBucketCommand({ Bucket: STAGED_PDFS_BUCKET }));

    documentClient = DynamoDBDocumentClient.from(dynamo);
    index = new DynamoDBStagedIndexStore({
      client: documentClient,
      tableName: STAGED_RECORDS_TABLE,
    });
    objectStore = new S3StagedObjectStore({
      bucket: STAGED_PDFS_BUCKET,
      region: REGION,
      client: s3,
    });
    changeLog = new DynamoDBStagedChangeLog({
      client: documentClient,
      tableName: STAGED_CHANGES_TABLE,
    });
    eventLogWriter = new DynamoDBEventLogWriter({
      client: documentClient,
      tableName: EVENT_LOG_TABLE,
    });
    eventLog = new DynamoDBEventLogPurger({
      client: documentClient,
      tableName: EVENT_LOG_TABLE,
    });
    deltaCursors = new DynamoDBDeltaCursorPurger({
      client: documentClient,
      tableName: DELTA_TOKENS_TABLE,
    });
  }, 180_000);

  afterAll(async () => {
    // Guard the handle: a rejected container.start() leaves `container`
    // undefined, and an unguarded stop() would bury the real error.
    await container?.stop();
  }, 30_000);

  it("purges one profile's staged changes, event log, delta cursor, staged rows and objects and leaves the other profile whole", async () => {
    const purgedRecords = ["a", "b"].map((name) =>
      createStagedRecord({
        profileId: "profile-purged",
        itemId: `item-${name}`,
        s3Key: `staging/v1/profile-purged/notes/${name}.pdf`,
      }),
    );
    const keptRecord = createStagedRecord({
      profileId: "profile-kept",
      itemId: "item-c",
      s3Key: "staging/v1/profile-kept/notes/c.pdf",
    });
    for (const record of [...purgedRecords, keptRecord]) {
      await index.upsert(record);
      await objectStore.put(record.s3Key, PDF_BYTES, { contentType: "application/pdf" });
    }
    await changeLog.append(createStagedChange("profile-purged", "item-a"));
    await changeLog.append(createStagedChange("profile-kept", "item-c"));
    await eventLogWriter.putIfAbsent(
      createEventLogDocument("onedrive://profiles/profile-purged", "event-1"),
    );
    await eventLogWriter.putIfAbsent(
      createEventLogDocument("onedrive://profiles/profile-purged", "event-2"),
    );
    await eventLogWriter.putIfAbsent(
      createEventLogDocument("onedrive://profiles/profile-kept", "event-3"),
    );
    await documentClient.send(
      new PutCommand({
        TableName: DELTA_TOKENS_TABLE,
        Item: {
          profileId: "profile-purged",
          deltaLink: "https://graph.example/delta?token=purged",
          updatedAt: "2026-09-01T00:00:00.000Z",
        },
      }),
    );
    await documentClient.send(
      new PutCommand({
        TableName: DELTA_TOKENS_TABLE,
        Item: {
          profileId: "profile-kept",
          deltaLink: "https://graph.example/delta?token=kept",
          updatedAt: "2026-09-01T00:00:00.000Z",
        },
      }),
    );

    const outcome = await purgeStagedStorageForProfile(
      { index, objectStore, stagedChanges: changeLog, eventLog, deltaCursors, pageSize: 1 },
      "profile-purged",
    );

    expect(outcome).toEqual({ status: "complete" });
    expect((await index.listByProfile("profile-purged")).records).toEqual([]);
    for (const record of purgedRecords) {
      expect(await objectStore.get(record.s3Key)).toBeNull();
    }
    const purgedChanges = await documentClient.send(
      new QueryCommand({
        TableName: STAGED_CHANGES_TABLE,
        KeyConditionExpression: "profileId = :profileId",
        ExpressionAttributeValues: { ":profileId": "profile-purged" },
      }),
    );
    expect(purgedChanges.Items ?? []).toEqual([]);
    const keptChanges = await documentClient.send(
      new QueryCommand({
        TableName: STAGED_CHANGES_TABLE,
        KeyConditionExpression: "profileId = :profileId",
        ExpressionAttributeValues: { ":profileId": "profile-kept" },
      }),
    );
    expect(keptChanges.Items).toHaveLength(3);
    const purgedEvents = await documentClient.send(
      new QueryCommand({
        TableName: EVENT_LOG_TABLE,
        KeyConditionExpression: "#source = :source",
        ExpressionAttributeNames: { "#source": "source" },
        ExpressionAttributeValues: { ":source": "onedrive://profiles/profile-purged" },
      }),
    );
    expect(purgedEvents.Items ?? []).toEqual([]);
    const keptEvents = await documentClient.send(
      new QueryCommand({
        TableName: EVENT_LOG_TABLE,
        KeyConditionExpression: "#source = :source",
        ExpressionAttributeNames: { "#source": "source" },
        ExpressionAttributeValues: { ":source": "onedrive://profiles/profile-kept" },
      }),
    );
    expect(keptEvents.Items).toHaveLength(1);
    const purgedDeltaCursor = await documentClient.send(
      new GetCommand({
        TableName: DELTA_TOKENS_TABLE,
        Key: { profileId: "profile-purged" },
      }),
    );
    expect(purgedDeltaCursor.Item).toBeUndefined();
    const keptDeltaCursor = await documentClient.send(
      new GetCommand({
        TableName: DELTA_TOKENS_TABLE,
        Key: { profileId: "profile-kept" },
      }),
    );
    expect(keptDeltaCursor.Item).toMatchObject({ profileId: "profile-kept" });
    expect((await index.listByProfile("profile-kept")).records).toHaveLength(1);
    expect(await objectStore.get(keptRecord.s3Key)).not.toBeNull();
  }, 60_000);

  it("resumes from the remaining event-log and staged rows across budgeted passes", async () => {
    const records = ["a", "b", "c"].map((name) =>
      createStagedRecord({
        profileId: "profile-budget",
        itemId: `item-${name}`,
        s3Key: `staging/v1/profile-budget/notes/${name}.pdf`,
      }),
    );
    for (const record of records) {
      await index.upsert(record);
      await objectStore.put(record.s3Key, PDF_BYTES, { contentType: "application/pdf" });
    }
    for (const id of ["event-1", "event-2", "event-3"]) {
      await eventLogWriter.putIfAbsent(
        createEventLogDocument("onedrive://profiles/profile-budget", id),
      );
    }
    await documentClient.send(
      new PutCommand({
        TableName: DELTA_TOKENS_TABLE,
        Item: {
          profileId: "profile-budget",
          deltaLink: "https://graph.example/delta?token=budget",
          updatedAt: "2026-09-01T00:00:00.000Z",
        },
      }),
    );
    const options = {
      index,
      objectStore,
      stagedChanges: changeLog,
      eventLog,
      deltaCursors,
      rowBudget: 2,
      objectBudget: 2,
    };

    const firstPass = await purgeStagedStorageForProfile(options, "profile-budget");

    expect(firstPass).toEqual({ status: "exhausted" });
    const eventsAfterFirst = await documentClient.send(
      new QueryCommand({
        TableName: EVENT_LOG_TABLE,
        KeyConditionExpression: "#source = :source",
        ExpressionAttributeNames: { "#source": "source" },
        ExpressionAttributeValues: { ":source": "onedrive://profiles/profile-budget" },
      }),
    );
    expect(eventsAfterFirst.Items).toHaveLength(1);
    expect((await index.listByProfile("profile-budget")).records).toHaveLength(3);
    const deltaAfterFirst = await documentClient.send(
      new GetCommand({
        TableName: DELTA_TOKENS_TABLE,
        Key: { profileId: "profile-budget" },
      }),
    );
    expect(deltaAfterFirst.Item).toBeDefined();

    const secondPass = await purgeStagedStorageForProfile(options, "profile-budget");

    expect(secondPass).toEqual({ status: "exhausted" });
    const eventsAfterSecond = await documentClient.send(
      new QueryCommand({
        TableName: EVENT_LOG_TABLE,
        KeyConditionExpression: "#source = :source",
        ExpressionAttributeNames: { "#source": "source" },
        ExpressionAttributeValues: { ":source": "onedrive://profiles/profile-budget" },
      }),
    );
    expect(eventsAfterSecond.Items ?? []).toEqual([]);
    const deltaAfterSecond = await documentClient.send(
      new GetCommand({
        TableName: DELTA_TOKENS_TABLE,
        Key: { profileId: "profile-budget" },
      }),
    );
    expect(deltaAfterSecond.Item).toBeUndefined();
    expect((await index.listByProfile("profile-budget")).records).toHaveLength(1);
    const remainingRecord = records[2];
    if (remainingRecord === undefined) {
      throw new Error("expected a third staged record");
    }
    expect(await objectStore.get(remainingRecord.s3Key)).not.toBeNull();

    const thirdPass = await purgeStagedStorageForProfile(options, "profile-budget");

    expect(thirdPass).toEqual({ status: "complete" });
    expect((await index.listByProfile("profile-budget")).records).toEqual([]);
    for (const record of records) {
      expect(await objectStore.get(record.s3Key)).toBeNull();
    }
  }, 60_000);

  it("purges an already-empty profile whose delta cursor row is missing without error", async () => {
    const outcome = await purgeStagedStorageForProfile(
      { index, objectStore, stagedChanges: changeLog, eventLog, deltaCursors },
      "profile-empty",
    );

    expect(outcome).toEqual({ status: "complete" });
  }, 60_000);

  it("purges a staged row whose object is already absent", async () => {
    const missingKey = "staging/v1/profile-missing-object/notes/missing.pdf";
    await index.upsert(
      createStagedRecord({
        profileId: "profile-missing-object",
        itemId: "item-1",
        s3Key: missingKey,
      }),
    );

    const outcome = await purgeStagedStorageForProfile(
      { index, objectStore, stagedChanges: changeLog, eventLog, deltaCursors },
      "profile-missing-object",
    );

    expect(outcome).toEqual({ status: "complete" });
    expect((await index.listByProfile("profile-missing-object")).records).toEqual([]);
    expect(await objectStore.get(missingKey)).toBeNull();
  }, 60_000);

  it("deletes a staged row whose s3Key is outside the profile prefix but leaves the foreign object alone", async () => {
    const foreignKey = "staging/v1/profile-foreign/notes/item-1.pdf";
    await index.upsert(
      createStagedRecord({
        profileId: "profile-prefix-mismatch",
        itemId: "item-1",
        s3Key: foreignKey,
      }),
    );
    await objectStore.put(foreignKey, PDF_BYTES, { contentType: "application/pdf" });

    const outcome = await purgeStagedStorageForProfile(
      { index, objectStore, stagedChanges: changeLog, eventLog, deltaCursors },
      "profile-prefix-mismatch",
    );

    expect(outcome).toEqual({ status: "complete" });
    expect((await index.listByProfile("profile-prefix-mismatch")).records).toEqual([]);
    expect(await objectStore.get(foreignKey)).not.toBeNull();
  }, 60_000);
});
