import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { CreateTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import type { Message } from "@aws-sdk/client-sqs";
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import type { DynamoDBStreamEvent, SQSBatchResponse, SQSEvent, SQSRecord } from "aws-lambda";
import { getProfile, markProfilePurged } from "@petroglyph/core";
import {
  DynamoDBStagedChangeLog,
  DynamoDBStagedIndexStore,
  S3StagedObjectStore,
  type StagedRecord,
} from "@petroglyph/staging-contracts";
import { DynamoDBDeltaCursorPurger } from "./delta-cursor-purge-ddb.js";
import { DynamoDBEventLogPurger } from "./event-log-purge-ddb.js";
import { createProfilePurgeHandler } from "./profile-purge-lambda.js";
import { createProfilePurgeQueue, type ProfileRef } from "./profile-purge-message.js";
import { purgeStagedStorageForProfile } from "./profile-purge.js";
import { createProfilePurgeWorkerHandler } from "./profile-purge-worker.js";

const REGION = "eu-west-2";
const CREDENTIALS = { accessKeyId: "test", secretAccessKey: "test" };
const STAGED_RECORDS_TABLE = "staged-records-handoff-int";
const STAGED_CHANGES_TABLE = "staged-changes-handoff-int";
const EVENT_LOG_TABLE = "event-log-handoff-int";
const DELTA_TOKENS_TABLE = "delta-tokens-handoff-int";
const SYNC_PROFILES_TABLE = "sync-profiles-handoff-int";
const STAGED_PDFS_BUCKET = "petroglyph-staged-pdfs-handoff-int";
const PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\n%%EOF");
const PURGED_AT = "2026-12-29T12:00:00.000Z";

function createStagedRecord(profileId: string, suffix: string): StagedRecord {
  return {
    profileId,
    subscriptionId: profileId,
    itemId: `item-${suffix}`,
    s3Key: `staging/v1/${profileId}/notes/${suffix}.pdf`,
    relativePath: "notes",
    name: `${suffix}.pdf`,
    source: "onedrive",
    mimeType: "application/pdf",
    status: "staged",
    createdAt: "2026-09-01T00:00:00.000Z",
  };
}

function createProfileRow(overrides: Partial<{ [key: string]: unknown }> = {}): {
  [key: string]: unknown;
} {
  return {
    userId: "user-1",
    profileId: "profile-1",
    name: "Profile",
    sourceFolderPath: "notes",
    pollingIntervalMinutes: 5,
    enabled: true,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    deletedAt: "2026-12-29T00:01:00.000Z",
    ...overrides,
  };
}

function requireString(value: string | undefined, label: string): string {
  if (value === undefined || value === "") {
    throw new Error(`expected ${label}`);
  }
  return value;
}

function toSqsRecord(message: Message): SQSRecord {
  return {
    messageId: requireString(message.MessageId, "a message id"),
    receiptHandle: requireString(message.ReceiptHandle, "a receipt handle"),
    body: requireString(message.Body, "a message body"),
    attributes: {
      ApproximateReceiveCount: message.Attributes?.["ApproximateReceiveCount"] ?? "1",
      SentTimestamp: message.Attributes?.["SentTimestamp"] ?? "0",
      SenderId: message.Attributes?.["SenderId"] ?? "sender",
      ApproximateFirstReceiveTimestamp:
        message.Attributes?.["ApproximateFirstReceiveTimestamp"] ?? "0",
    },
    messageAttributes: {},
    md5OfBody: message.MD5OfBody ?? "",
    eventSource: "aws:sqs",
    eventSourceARN: "arn:aws:sqs:eu-west-2:000000000000:petroglyph-profile-purge-handoff",
    awsRegion: REGION,
  };
}

function createStreamEvent(profile: ProfileRef): DynamoDBStreamEvent {
  return {
    Records: [
      {
        eventID: "event-1",
        eventName: "MODIFY",
        eventVersion: "1.1",
        eventSource: "aws:dynamodb",
        awsRegion: REGION,
        dynamodb: {
          ApproximateCreationDateTime: 1_700_000_000,
          SequenceNumber: "1",
          SizeBytes: 100,
          StreamViewType: "NEW_AND_OLD_IMAGES",
          NewImage: {
            userId: { S: profile.userId },
            profileId: { S: profile.profileId },
            deletedAt: { S: "2026-12-29T00:01:00.000Z" },
          },
          OldImage: {
            userId: { S: profile.userId },
            profileId: { S: profile.profileId },
          },
        },
        eventSourceARN: "arn:aws:dynamodb:eu-west-2:000000000000:table/sync-profiles/stream/x",
      },
    ],
  };
}

describe("profile purge SQS handoff, continuation and DLQ against LocalStack", () => {
  let container: StartedTestContainer | undefined;
  let documentClient: DynamoDBDocumentClient;
  let sqs: SQSClient;
  let index: DynamoDBStagedIndexStore;
  let objectStore: S3StagedObjectStore;
  let changeLog: DynamoDBStagedChangeLog;
  let eventLog: DynamoDBEventLogPurger;
  let deltaCursors: DynamoDBDeltaCursorPurger;

  beforeAll(async () => {
    container = await new GenericContainer("localstack/localstack:3.8.1")
      .withExposedPorts(4566)
      .withEnvironment({
        SERVICES: "dynamodb,s3,sqs",
        AWS_ACCESS_KEY_ID: CREDENTIALS.accessKeyId,
        AWS_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey,
        AWS_DEFAULT_REGION: REGION,
      })
      .withWaitStrategy(Wait.forLogMessage(/Ready\./))
      .withStartupTimeout(120_000)
      .start();

    const endpoint = `http://localhost:${container.getMappedPort(4566)}`;
    const dynamo = new DynamoDBClient({ region: REGION, endpoint, credentials: CREDENTIALS });
    const s3 = new S3Client({
      region: REGION,
      endpoint,
      forcePathStyle: true,
      credentials: CREDENTIALS,
    });
    sqs = new SQSClient({ region: REGION, endpoint, credentials: CREDENTIALS });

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
        BillingMode: "PAY_PER_REQUEST",
      }),
    );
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
    await container?.stop();
  }, 30_000);

  async function createQueuePair(name: string): Promise<{ queueUrl: string; dlqUrl: string }> {
    const dlq = await sqs.send(
      new CreateQueueCommand({
        QueueName: `${name}-dlq`,
        Attributes: { MessageRetentionPeriod: "86400" },
      }),
    );
    const dlqUrl = requireString(dlq.QueueUrl, "the DLQ URL");
    const dlqAttributes = await sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: dlqUrl,
        AttributeNames: ["QueueArn"],
      }),
    );
    const dlqArn = requireString(dlqAttributes.Attributes?.["QueueArn"], "the DLQ ARN");
    const source = await sqs.send(
      new CreateQueueCommand({
        QueueName: name,
        Attributes: {
          VisibilityTimeout: "30",
          RedrivePolicy: JSON.stringify({
            deadLetterTargetArn: dlqArn,
            maxReceiveCount: "3",
          }),
        },
      }),
    );
    return { queueUrl: requireString(source.QueueUrl, "the queue URL"), dlqUrl };
  }

  async function sendMessage(queueUrl: string, profile: ProfileRef): Promise<void> {
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify(profile),
      }),
    );
  }

  async function receiveMessage(
    queueUrl: string,
    visibilityTimeout?: number,
  ): Promise<Message | undefined> {
    const response = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: 1,
        MessageSystemAttributeNames: ["ApproximateReceiveCount"],
        ...(visibilityTimeout === undefined ? {} : { VisibilityTimeout: visibilityTimeout }),
      }),
    );
    return response.Messages?.[0];
  }

  async function ackMessage(queueUrl: string, message: Message): Promise<void> {
    await sqs.send(
      new DeleteMessageCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: requireString(message.ReceiptHandle, "a receipt handle"),
      }),
    );
  }

  function createWorker(options: {
    queueUrl: string;
    rowBudget?: number;
    objectBudget?: number;
    pageSize?: number;
    markTime?: () => string;
  }): (event: SQSEvent) => Promise<SQSBatchResponse> {
    const queue = createProfilePurgeQueue({ client: sqs, queueUrl: options.queueUrl });
    const markTime = options.markTime ?? (() => PURGED_AT);
    return createProfilePurgeWorkerHandler({
      readProfile: (profile) =>
        getProfile(documentClient, SYNC_PROFILES_TABLE, profile.userId, profile.profileId),
      purge: (profile) =>
        purgeStagedStorageForProfile(
          {
            index,
            objectStore,
            stagedChanges: changeLog,
            eventLog,
            deltaCursors,
            ...(options.rowBudget === undefined ? {} : { rowBudget: options.rowBudget }),
            ...(options.objectBudget === undefined ? {} : { objectBudget: options.objectBudget }),
            ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
          },
          profile.profileId,
        ),
      sendContinuation: (profile) => queue.send(profile),
      markPurged: (profile) =>
        markProfilePurged(
          documentClient,
          SYNC_PROFILES_TABLE,
          profile.userId,
          profile.profileId,
          markTime(),
        ),
      log: () => undefined,
    });
  }

  it("stream handler enqueues one message, and the worker converges a profile larger than three times the old budget to purgedAt", async () => {
    const profile: ProfileRef = { userId: "user-1", profileId: "profile-large" };
    const { queueUrl } = await createQueuePair("purge-handoff-large");
    const queue = createProfilePurgeQueue({ client: sqs, queueUrl });
    const streamHandler = createProfilePurgeHandler({
      enqueue: (message) => queue.send(message),
      log: () => undefined,
    });
    await documentClient.send(
      new PutCommand({
        TableName: SYNC_PROFILES_TABLE,
        Item: createProfileRow({ profileId: profile.profileId }),
      }),
    );
    const records = Array.from({ length: 310 }, (_, position) =>
      createStagedRecord(profile.profileId, String(position + 1).padStart(3, "0")),
    );
    for (const record of records) {
      await index.upsert(record);
      await objectStore.put(record.s3Key, PDF_BYTES, { contentType: "application/pdf" });
    }

    const streamResponse = await streamHandler(createStreamEvent(profile));

    expect(streamResponse.batchItemFailures).toEqual([]);
    const message = await receiveMessage(queueUrl);
    if (message === undefined) {
      throw new Error("expected the stream handler to enqueue a purge message");
    }
    expect(JSON.parse(requireString(message.Body, "a message body"))).toEqual(profile);
    expect(await receiveMessage(queueUrl)).toBeUndefined();

    const worker = createWorker({ queueUrl });
    const workerResponse = await worker({ Records: [toSqsRecord(message)] });
    await ackMessage(queueUrl, message);

    expect(workerResponse.batchItemFailures).toEqual([]);
    expect((await index.listByProfile(profile.profileId)).records).toEqual([]);
    expect(await objectStore.get(records[0]?.s3Key ?? "")).toBeNull();
    const profileRow = await documentClient.send(
      new GetCommand({
        TableName: SYNC_PROFILES_TABLE,
        Key: { userId: profile.userId, profileId: profile.profileId },
      }),
    );
    expect(profileRow.Item?.["purgedAt"]).toBe(PURGED_AT);
  }, 60_000);

  it("enqueues a continuation when work remains and marks purgedAt only after the final pass", async () => {
    const profile: ProfileRef = { userId: "user-1", profileId: "profile-continue" };
    const { queueUrl } = await createQueuePair("purge-handoff-continue");
    await documentClient.send(
      new PutCommand({
        TableName: SYNC_PROFILES_TABLE,
        Item: createProfileRow({ profileId: profile.profileId }),
      }),
    );
    const records = ["a", "b", "c"].map((suffix) => createStagedRecord(profile.profileId, suffix));
    for (const record of records) {
      await index.upsert(record);
      await objectStore.put(record.s3Key, PDF_BYTES, { contentType: "application/pdf" });
    }
    await sendMessage(queueUrl, profile);
    const worker = createWorker({ queueUrl, objectBudget: 2 });

    const firstMessage = await receiveMessage(queueUrl);
    if (firstMessage === undefined) {
      throw new Error("expected the initial purge message");
    }
    const firstResponse = await worker({ Records: [toSqsRecord(firstMessage)] });
    await ackMessage(queueUrl, firstMessage);

    expect(firstResponse.batchItemFailures).toEqual([]);
    const beforeFinal = await documentClient.send(
      new GetCommand({
        TableName: SYNC_PROFILES_TABLE,
        Key: { userId: profile.userId, profileId: profile.profileId },
      }),
    );
    expect(beforeFinal.Item?.["purgedAt"]).toBeUndefined();

    const continuation = await receiveMessage(queueUrl);
    if (continuation === undefined) {
      throw new Error("expected the worker to enqueue a continuation");
    }
    expect(JSON.parse(requireString(continuation.Body, "a continuation body"))).toEqual(profile);
    const secondResponse = await worker({ Records: [toSqsRecord(continuation)] });
    await ackMessage(queueUrl, continuation);

    expect(secondResponse.batchItemFailures).toEqual([]);
    const afterFinal = await documentClient.send(
      new GetCommand({
        TableName: SYNC_PROFILES_TABLE,
        Key: { userId: profile.userId, profileId: profile.profileId },
      }),
    );
    expect(afterFinal.Item?.["purgedAt"]).toBe(PURGED_AT);
    expect((await index.listByProfile(profile.profileId)).records).toEqual([]);
    for (const record of records) {
      expect(await objectStore.get(record.s3Key)).toBeNull();
    }
  }, 60_000);

  it("converges duplicate delivery and a duplicate continuation to one purgedAt", async () => {
    const profile: ProfileRef = { userId: "user-1", profileId: "profile-duplicate" };
    const { queueUrl } = await createQueuePair("purge-handoff-duplicate");
    await documentClient.send(
      new PutCommand({
        TableName: SYNC_PROFILES_TABLE,
        Item: createProfileRow({ profileId: profile.profileId }),
      }),
    );
    const records = ["a", "b"].map((suffix) => createStagedRecord(profile.profileId, suffix));
    for (const record of records) {
      await index.upsert(record);
      await objectStore.put(record.s3Key, PDF_BYTES, { contentType: "application/pdf" });
    }
    await sendMessage(queueUrl, profile);
    await sendMessage(queueUrl, profile);
    const timestamps = ["2026-12-29T12:00:00.000Z", "2026-12-29T13:00:00.000Z"];
    let timestampIndex = 0;
    const worker = createWorker({
      queueUrl,
      objectBudget: 1,
      markTime: () => timestamps[Math.min(timestampIndex++, timestamps.length - 1)] ?? PURGED_AT,
    });

    for (let delivery = 0; delivery < 2; delivery += 1) {
      const message = await receiveMessage(queueUrl);
      if (message === undefined) {
        throw new Error(`expected duplicate delivery ${delivery + 1}`);
      }
      const response = await worker({ Records: [toSqsRecord(message)] });
      await ackMessage(queueUrl, message);
      expect(response.batchItemFailures).toEqual([]);
    }

    const continuation = await receiveMessage(queueUrl);
    if (continuation === undefined) {
      throw new Error("expected the continuation message");
    }
    const continuationResponse = await worker({ Records: [toSqsRecord(continuation)] });
    await ackMessage(queueUrl, continuation);
    expect(continuationResponse.batchItemFailures).toEqual([]);

    await sendMessage(queueUrl, profile);
    const duplicateContinuation = await receiveMessage(queueUrl);
    if (duplicateContinuation === undefined) {
      throw new Error("expected the duplicate continuation message");
    }
    const duplicateResponse = await worker({ Records: [toSqsRecord(duplicateContinuation)] });
    await ackMessage(queueUrl, duplicateContinuation);
    expect(duplicateResponse.batchItemFailures).toEqual([]);

    const stored = await documentClient.send(
      new GetCommand({
        TableName: SYNC_PROFILES_TABLE,
        Key: { userId: profile.userId, profileId: profile.profileId },
      }),
    );
    expect(stored.Item?.["purgedAt"]).toBe(PURGED_AT);
    expect(await index.listByProfile(profile.profileId)).toEqual({ records: [] });
  }, 60_000);

  it("hands off a continuation for a mismatch-heavy profile instead of looping in one pass", async () => {
    const profile: ProfileRef = { userId: "user-1", profileId: "profile-mismatch" };
    const foreignProfile = "profile-foreign";
    const { queueUrl } = await createQueuePair("purge-handoff-mismatch");
    await documentClient.send(
      new PutCommand({
        TableName: SYNC_PROFILES_TABLE,
        Item: createProfileRow({ profileId: profile.profileId }),
      }),
    );
    const records = ["a", "b", "c"].map((suffix) => ({
      ...createStagedRecord(profile.profileId, suffix),
      s3Key: `staging/v1/${foreignProfile}/notes/${suffix}.pdf`,
    }));
    for (const record of records) {
      await index.upsert(record);
      await objectStore.put(record.s3Key, PDF_BYTES, { contentType: "application/pdf" });
    }
    await sendMessage(queueUrl, profile);
    const worker = createWorker({ queueUrl, objectBudget: 2 });

    const firstMessage = await receiveMessage(queueUrl);
    if (firstMessage === undefined) {
      throw new Error("expected the initial purge message");
    }
    const firstResponse = await worker({ Records: [toSqsRecord(firstMessage)] });
    await ackMessage(queueUrl, firstMessage);

    expect(firstResponse.batchItemFailures).toEqual([]);
    expect((await index.listByProfile(profile.profileId)).records).toHaveLength(1);
    const beforeFinal = await documentClient.send(
      new GetCommand({
        TableName: SYNC_PROFILES_TABLE,
        Key: { userId: profile.userId, profileId: profile.profileId },
      }),
    );
    expect(beforeFinal.Item?.["purgedAt"]).toBeUndefined();

    const continuation = await receiveMessage(queueUrl);
    if (continuation === undefined) {
      throw new Error("expected the worker to enqueue a continuation");
    }
    expect(JSON.parse(requireString(continuation.Body, "a continuation body"))).toEqual(profile);
    const secondResponse = await worker({ Records: [toSqsRecord(continuation)] });
    await ackMessage(queueUrl, continuation);

    expect(secondResponse.batchItemFailures).toEqual([]);
    expect((await index.listByProfile(profile.profileId)).records).toEqual([]);
    const afterFinal = await documentClient.send(
      new GetCommand({
        TableName: SYNC_PROFILES_TABLE,
        Key: { userId: profile.userId, profileId: profile.profileId },
      }),
    );
    expect(afterFinal.Item?.["purgedAt"]).toBe(PURGED_AT);
    for (const record of records) {
      expect(await objectStore.get(record.s3Key)).not.toBeNull();
    }
  }, 60_000);

  it("moves a message to the real DLQ after maxReceiveCount 3 receives", async () => {
    const profile: ProfileRef = { userId: "user-1", profileId: "profile-poison" };
    const { queueUrl, dlqUrl } = await createQueuePair("purge-handoff-dlq");
    await documentClient.send(
      new PutCommand({
        TableName: SYNC_PROFILES_TABLE,
        Item: createProfileRow({ profileId: profile.profileId }),
      }),
    );
    await sendMessage(queueUrl, profile);
    const failingWorker = createProfilePurgeWorkerHandler({
      readProfile: (candidate) =>
        getProfile(documentClient, SYNC_PROFILES_TABLE, candidate.userId, candidate.profileId),
      purge: () => Promise.reject(new Error("storage unavailable")),
      sendContinuation: () => Promise.resolve(),
      markPurged: () => Promise.resolve("purged"),
      log: () => undefined,
    });

    const receiveCounts: string[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const message = await receiveMessage(queueUrl, 0);
      if (message === undefined) {
        break;
      }
      receiveCounts.push(message.Attributes?.["ApproximateReceiveCount"] ?? "");
      const response = await failingWorker({ Records: [toSqsRecord(message)] });
      expect(response.batchItemFailures).toHaveLength(1);
    }

    expect(receiveCounts).toEqual(["1", "2", "3"]);
    const deadLetter = await receiveMessage(dlqUrl, 0);
    if (deadLetter === undefined) {
      throw new Error("expected the poison message in the dead-letter queue");
    }
    expect(JSON.parse(requireString(deadLetter.Body, "a DLQ message body"))).toEqual(profile);
  }, 60_000);
});
