import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { CreateTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import type { SQSEvent, SQSRecord } from "aws-lambda";
import type { CloudEvent } from "@petroglyph/events";
import {
  DynamoDBStagedChangeLog,
  DynamoDBStagedIndexStore,
  S3StagedObjectStore,
  type FileDeletedData,
  type FileStagedData,
} from "@petroglyph/staging-contracts";
import { createDispatchHandler, type DispatchDependencies } from "./dispatch.js";
import { LiveProfileLookup } from "./profile-lookup-ddb.js";

const REGION = "eu-west-2";
const CREDENTIALS = { accessKeyId: "test", secretAccessKey: "test" };
const STAGED_RECORDS_TABLE = "staged-records-int";
const STAGED_CHANGES_TABLE = "staged-changes-int";
const SYNC_PROFILES_TABLE = "sync-profiles-int";
const STAGED_PDFS_BUCKET = "petroglyph-staged-pdfs-int";
const PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\n%%EOF");

/** Wraps staged payloads in the CE envelope the forwarder serialises onto the queue. */
function createStagedEvent(data: FileStagedData): CloudEvent<FileStagedData> {
  return {
    specversion: "1.0",
    id: `emission-${data.profileId}-${data.itemId}`,
    source: `onedrive://profiles/${data.profileId}`,
    type: "petroglyph.file.staged",
    time: "2026-09-01T00:00:00.000Z",
    datacontenttype: "application/json",
    dataschema: "https://schemas.petroglyph.dev/file-staged/v1.json",
    subject: `files/${data.itemId}`,
    data,
  };
}

function createDeletedEvent(data: FileDeletedData): CloudEvent<FileDeletedData> {
  return {
    specversion: "1.0",
    id: `emission-${data.profileId}-${data.itemId}`,
    source: `onedrive://profiles/${data.profileId}`,
    type: "petroglyph.file.deleted",
    time: "2026-09-02T00:00:00.000Z",
    datacontenttype: "application/json",
    dataschema: "https://schemas.petroglyph.dev/file-deleted/v1.json",
    subject: `files/${data.itemId}`,
    data,
  };
}

function createSqsRecord(document: CloudEvent<unknown>, messageId: string): SQSRecord {
  return {
    messageId,
    receiptHandle: `receipt-${messageId}`,
    body: JSON.stringify(document),
    attributes: {
      ApproximateReceiveCount: "1",
      SentTimestamp: "1",
      SenderId: "sender",
      ApproximateFirstReceiveTimestamp: "1",
    },
    messageAttributes: {},
    md5OfBody: "md5",
    eventSource: "aws:sqs",
    eventSourceARN: "arn:aws:sqs:eu-west-2:000000000000:petroglyph-staged-events-int.fifo",
    awsRegion: REGION,
  };
}

describe("dispatch handler against LocalStack staged_records + S3", () => {
  let container: StartedTestContainer | undefined;
  let index: DynamoDBStagedIndexStore;
  let changeLog: DynamoDBStagedChangeLog;
  let objectStore: S3StagedObjectStore;
  let docClient: DynamoDBDocumentClient;
  let handler: ReturnType<typeof createDispatchHandler>;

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
        TableName: SYNC_PROFILES_TABLE,
        KeySchema: [
          { AttributeName: "userId", KeyType: "HASH" },
          { AttributeName: "profileId", KeyType: "RANGE" },
        ],
        AttributeDefinitions: [
          { AttributeName: "userId", AttributeType: "S" },
          { AttributeName: "profileId", AttributeType: "S" },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: "profileId-index",
            KeySchema: [{ AttributeName: "profileId", KeyType: "HASH" }],
            Projection: { ProjectionType: "ALL" },
          },
        ],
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

    docClient = DynamoDBDocumentClient.from(dynamo);
    index = new DynamoDBStagedIndexStore({
      client: docClient,
      tableName: STAGED_RECORDS_TABLE,
    });
    objectStore = new S3StagedObjectStore({
      bucket: STAGED_PDFS_BUCKET,
      region: REGION,
      client: s3,
    });
    changeLog = new DynamoDBStagedChangeLog({
      client: docClient,
      tableName: STAGED_CHANGES_TABLE,
    });
    await docClient.send(
      new PutCommand({
        TableName: SYNC_PROFILES_TABLE,
        Item: { userId: "user-1", profileId: "profile-1" },
      }),
    );
    await docClient.send(
      new PutCommand({
        TableName: SYNC_PROFILES_TABLE,
        Item: { userId: "user-1", profileId: "profile-2" },
      }),
    );
    await docClient.send(
      new PutCommand({
        TableName: SYNC_PROFILES_TABLE,
        Item: {
          userId: "user-1",
          profileId: "profile-deleted",
          deletedAt: "2026-09-02T00:00:00.000Z",
        },
      }),
    );
    const liveProfileLookup = new LiveProfileLookup({
      client: docClient,
      tableName: SYNC_PROFILES_TABLE,
    });
    const dependencies: DispatchDependencies = {
      index,
      objectStore,
      changeLog,
      findLiveProfile: (profileId) => liveProfileLookup.find(profileId),
      log: () => undefined,
    };
    handler = createDispatchHandler(dependencies);
  }, 180_000);

  afterAll(async () => {
    // Guard the handle: a rejected container.start() leaves `container`
    // undefined, and an unguarded stop() would bury the real error.
    await container?.stop();
  }, 30_000);

  it("writes a staged_records row for each staged CloudEvent in the batch", async () => {
    const response = await handler({
      Records: [
        createSqsRecord(
          createStagedEvent({
            profileId: "profile-1",
            source: "onedrive",
            changeType: "created",
            itemId: "item-1",
            name: "a.pdf",
            relativePath: "notes",
            s3Key: "staging/v1/profile-1/notes/a.pdf",
            mimeType: "application/pdf",
          }),
          "message-1",
        ),
        createSqsRecord(
          createStagedEvent({
            profileId: "profile-2",
            source: "onedrive",
            changeType: "updated",
            itemId: "item-2",
            name: "b.pdf",
            relativePath: "reports",
            s3Key: "staging/v1/profile-2/reports/b.pdf",
            mimeType: "application/pdf",
          }),
          "message-2",
        ),
      ],
    } satisfies SQSEvent);

    expect(response.batchItemFailures).toEqual([]);
    expect(await index.get("profile-1", "item-1")).toMatchObject({
      profileId: "profile-1",
      itemId: "item-1",
      s3Key: "staging/v1/profile-1/notes/a.pdf",
      name: "a.pdf",
      relativePath: "notes",
      status: "staged",
    });
    expect(await index.get("profile-2", "item-2")).toMatchObject({
      profileId: "profile-2",
      itemId: "item-2",
      s3Key: "staging/v1/profile-2/reports/b.pdf",
      status: "staged",
    });
  }, 60_000);

  it("deletes the staged S3 object and removes its row for a deleted CloudEvent", async () => {
    const s3Key = "staging/v1/profile-1/notes/a.pdf";
    await objectStore.put(s3Key, PDF_BYTES, { contentType: "application/pdf" });
    await index.upsert({
      profileId: "profile-1",
      subscriptionId: "profile-1",
      itemId: "item-1",
      s3Key,
      relativePath: "notes",
      name: "a.pdf",
      source: "onedrive",
      mimeType: "application/pdf",
      status: "staged",
      createdAt: "2026-09-01T00:00:00.000Z",
    });

    const response = await handler({
      Records: [
        createSqsRecord(
          createDeletedEvent({
            profileId: "profile-1",
            source: "onedrive",
            changeType: "deleted",
            itemId: "item-1",
            relativePath: "notes/a.pdf",
            s3Key,
          }),
          "message-1",
        ),
      ],
    } satisfies SQSEvent);

    expect(response.batchItemFailures).toEqual([]);
    expect(await objectStore.get(s3Key)).toBeNull();
    expect(await index.get("profile-1", "item-1")).toBeNull();
  }, 60_000);

  // Graph strips the name and the parent path on delete, so the adapter emits
  // only the item identity. The row's stored key is what names the object.
  it("removes the row and its object for a path-less deleted CloudEvent", async () => {
    const s3Key = "staging/v1/profile-1/reports/b.pdf";
    await objectStore.put(s3Key, PDF_BYTES, { contentType: "application/pdf" });
    await index.upsert({
      profileId: "profile-1",
      subscriptionId: "profile-1",
      itemId: "item-2",
      s3Key,
      relativePath: "reports",
      name: "b.pdf",
      source: "onedrive",
      mimeType: "application/pdf",
      status: "staged",
      createdAt: "2026-09-01T00:00:00.000Z",
    });

    const response = await handler({
      Records: [
        createSqsRecord(
          createDeletedEvent({
            profileId: "profile-1",
            source: "onedrive",
            changeType: "deleted",
            itemId: "item-2",
          }),
          "message-2",
        ),
      ],
    } satisfies SQSEvent);

    expect(response.batchItemFailures).toEqual([]);
    expect(await objectStore.get(s3Key)).toBeNull();
    expect(await index.get("profile-1", "item-2")).toBeNull();
  }, 60_000);

  it("skips staged and deleted events for a soft-deleted profile without writing rows or a change log", async () => {
    const response = await handler({
      Records: [
        createSqsRecord(
          createStagedEvent({
            profileId: "profile-deleted",
            source: "onedrive",
            changeType: "created",
            itemId: "item-deleted-stage",
            name: "gone.pdf",
            relativePath: "notes",
            s3Key: "staging/v1/profile-deleted/notes/gone.pdf",
            mimeType: "application/pdf",
          }),
          "message-deleted-stage",
        ),
        createSqsRecord(
          createDeletedEvent({
            profileId: "profile-deleted",
            source: "onedrive",
            changeType: "deleted",
            itemId: "item-deleted-delete",
            relativePath: "notes/gone.pdf",
            s3Key: "staging/v1/profile-deleted/notes/gone.pdf",
          }),
          "message-deleted-delete",
        ),
      ],
    } satisfies SQSEvent);

    expect(response.batchItemFailures).toEqual([]);
    expect(await index.get("profile-deleted", "item-deleted-stage")).toBeNull();
    const partition = await docClient.send(
      new QueryCommand({
        TableName: STAGED_CHANGES_TABLE,
        KeyConditionExpression: "profileId = :profileId",
        ExpressionAttributeValues: { ":profileId": "profile-deleted" },
      }),
    );
    expect(partition.Items ?? []).toEqual([]);
  }, 60_000);

  it("writes no staged row or change-log row when the profile is deleted between lookup and apply", async () => {
    const userId = "user-race-stage";
    const profileId = "profile-race-stage";
    await docClient.send(
      new PutCommand({
        TableName: SYNC_PROFILES_TABLE,
        Item: { userId, profileId },
      }),
    );
    const raceHandler = createDispatchHandler({
      index,
      objectStore,
      changeLog,
      findLiveProfile: async () => {
        await docClient.send(
          new UpdateCommand({
            TableName: SYNC_PROFILES_TABLE,
            Key: { userId, profileId },
            UpdateExpression: "SET deletedAt = :deletedAt",
            ExpressionAttributeValues: { ":deletedAt": "2026-09-02T00:00:00.000Z" },
          }),
        );
        return { tableName: SYNC_PROFILES_TABLE, userId, profileId };
      },
      log: () => undefined,
    });

    const response = await raceHandler({
      Records: [
        createSqsRecord(
          createStagedEvent({
            profileId,
            source: "onedrive",
            changeType: "created",
            itemId: "item-race-stage",
            name: "race.pdf",
            relativePath: "notes",
            s3Key: "staging/v1/profile-race-stage/notes/race.pdf",
            mimeType: "application/pdf",
          }),
          "message-race-stage",
        ),
      ],
    } satisfies SQSEvent);

    expect(response.batchItemFailures).toEqual([]);
    expect(await index.get(profileId, "item-race-stage")).toBeNull();
    const partition = await docClient.send(
      new QueryCommand({
        TableName: STAGED_CHANGES_TABLE,
        KeyConditionExpression: "profileId = :profileId",
        ExpressionAttributeValues: { ":profileId": profileId },
      }),
    );
    expect(partition.Items ?? []).toEqual([]);
  }, 60_000);

  it("writes no change-log row when a deleted event races a profile deletion", async () => {
    const userId = "user-race-delete";
    const profileId = "profile-race-delete";
    await docClient.send(
      new PutCommand({
        TableName: SYNC_PROFILES_TABLE,
        Item: { userId, profileId },
      }),
    );
    const raceHandler = createDispatchHandler({
      index,
      objectStore,
      changeLog,
      findLiveProfile: async () => {
        await docClient.send(
          new UpdateCommand({
            TableName: SYNC_PROFILES_TABLE,
            Key: { userId, profileId },
            UpdateExpression: "SET deletedAt = :deletedAt",
            ExpressionAttributeValues: { ":deletedAt": "2026-09-02T00:00:00.000Z" },
          }),
        );
        return { tableName: SYNC_PROFILES_TABLE, userId, profileId };
      },
      log: () => undefined,
    });

    const response = await raceHandler({
      Records: [
        createSqsRecord(
          createDeletedEvent({
            profileId,
            source: "onedrive",
            changeType: "deleted",
            itemId: "item-race-delete",
            relativePath: "notes/race.pdf",
            s3Key: "staging/v1/profile-race-delete/notes/race.pdf",
          }),
          "message-race-delete",
        ),
      ],
    } satisfies SQSEvent);

    expect(response.batchItemFailures).toEqual([]);
    const partition = await docClient.send(
      new QueryCommand({
        TableName: STAGED_CHANGES_TABLE,
        KeyConditionExpression: "profileId = :profileId",
        ExpressionAttributeValues: { ":profileId": profileId },
      }),
    );
    expect(partition.Items ?? []).toEqual([]);
  }, 60_000);
});
