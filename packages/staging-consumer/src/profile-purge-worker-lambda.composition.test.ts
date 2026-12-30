import { BatchWriteCommand, GetCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import type { SQSEvent } from "aws-lambda";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqsRecord } from "./test-support.js";

const mockDocSend = vi.hoisted(() => vi.fn<(command: unknown) => Promise<unknown>>());
const mockSqsSend = vi.hoisted(() => vi.fn<(command: unknown) => Promise<unknown>>());
const mockS3Send = vi.hoisted(() => vi.fn<(command: unknown) => Promise<unknown>>());
const mockS3Ctor = vi.hoisted(() => vi.fn<(options: unknown) => void>());
const mockSqsCtor = vi.hoisted(() => vi.fn<(options: unknown) => void>());

vi.mock("@aws-sdk/lib-dynamodb", async (importOriginal) => {
  const actual = await importOriginal();
  return Object.assign({}, actual as object, {
    DynamoDBDocumentClient: {
      from: () => ({ send: mockDocSend }),
    },
  });
});

vi.mock("@aws-sdk/client-sqs", async (importOriginal) => {
  const actual = await importOriginal();
  return Object.assign({}, actual as object, {
    SQSClient: class {
      constructor(options: unknown) {
        mockSqsCtor(options);
      }
      send = mockSqsSend;
    },
  });
});

vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
  const actual = await importOriginal();
  return Object.assign({}, actual as object, {
    S3Client: class {
      constructor(options: unknown) {
        mockS3Ctor(options);
      }
      send = mockS3Send;
    },
  });
});

import { handler } from "./profile-purge-worker-lambda.js";

const TABLES = {
  SYNC_PROFILES_TABLE: "petroglyph-sync-profiles-qa",
  FILE_RECORDS_TABLE: "petroglyph-file-records-qa",
  STAGED_CHANGES_TABLE: "petroglyph-staged-changes-qa",
  EVENT_LOG_TABLE: "petroglyph-event-log-qa",
  DELTA_CURSOR_TABLE: "petroglyph-delta-tokens-qa",
};
const BUCKET = "petroglyph-staged-pdfs-qa";
const QUEUE_URL = "https://sqs.eu-west-1.amazonaws.com/000000000000/petroglyph-profile-purge-qa";
const REGION = "eu-west-1";
const PURGED_AT = "2026-12-29T12:00:00.000Z";
const PROFILE = { userId: "user-1", profileId: "profile-1" };

function createEvent(): SQSEvent {
  return {
    Records: [createSqsRecord(JSON.stringify(PROFILE), "message-1")],
  };
}

function createDeletedProfileRow(): { [key: string]: unknown } {
  return {
    ...PROFILE,
    name: "Profile",
    sourceFolderPath: "notes",
    pollingIntervalMinutes: 5,
    enabled: true,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    deletedAt: "2026-12-29T00:01:00.000Z",
  };
}

function createStagedRecordRow(): { [key: string]: unknown } {
  return {
    profileId: PROFILE.profileId,
    subscriptionId: PROFILE.profileId,
    itemId: "item-1",
    s3Key: `staging/v1/${PROFILE.profileId}/notes/item-1.pdf`,
    relativePath: "notes",
    name: "item-1.pdf",
    source: "onedrive",
    mimeType: "application/pdf",
    status: "staged",
    createdAt: "2026-12-29T00:00:00.000Z",
  };
}

describe("profile purge worker lambda composition", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(PURGED_AT));
    mockDocSend.mockReset();
    mockSqsSend.mockReset().mockResolvedValue({});
    mockS3Send.mockReset().mockResolvedValue({ Errors: [] });
    mockS3Ctor.mockReset();
    mockSqsCtor.mockReset();
    for (const [name, value] of Object.entries(TABLES)) {
      vi.stubEnv(name, value);
    }
    vi.stubEnv("STAGED_PDFS_BUCKET", BUCKET);
    vi.stubEnv("PROFILE_PURGE_QUEUE_URL", QUEUE_URL);
    vi.stubEnv("AWS_REGION", REGION);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("wires tables, bucket, region, strong profile read and purge timestamp from the environment", async () => {
    mockDocSend.mockImplementation((command: unknown) => {
      if (command instanceof GetCommand) {
        return Promise.resolve({ Item: createDeletedProfileRow() });
      }
      if (command instanceof QueryCommand) {
        if (command.input.TableName === TABLES.FILE_RECORDS_TABLE) {
          return Promise.resolve({ Items: [createStagedRecordRow()] });
        }
        return Promise.resolve({ Items: [] });
      }
      return Promise.resolve({});
    });

    const response = await handler(createEvent());

    expect(response.batchItemFailures).toEqual([]);
    const commands = mockDocSend.mock.calls.map((call) => call[0]);

    const getCommand = commands.find((command) => command instanceof GetCommand);
    if (!(getCommand instanceof GetCommand)) {
      throw new Error("expected a GetCommand for the profile read");
    }
    expect(getCommand.input).toMatchObject({
      TableName: TABLES.SYNC_PROFILES_TABLE,
      Key: PROFILE,
      ConsistentRead: true,
    });

    const queries = commands.filter((command) => command instanceof QueryCommand);
    expect(queries.map((command) => command.input.TableName)).toEqual([
      TABLES.STAGED_CHANGES_TABLE,
      TABLES.EVENT_LOG_TABLE,
      TABLES.FILE_RECORDS_TABLE,
    ]);
    for (const query of queries) {
      expect(query.input.ConsistentRead).toBe(true);
    }

    const deltaDelete = commands.find((command) => command instanceof BatchWriteCommand);
    if (!(deltaDelete instanceof BatchWriteCommand)) {
      throw new Error("expected a BatchWriteCommand for the delta cursor");
    }
    expect(deltaDelete.input.RequestItems?.[TABLES.DELTA_CURSOR_TABLE]).toEqual([
      { DeleteRequest: { Key: { profileId: PROFILE.profileId } } },
    ]);

    expect(mockS3Ctor).toHaveBeenCalledWith(expect.objectContaining({ region: REGION }));
    const s3Command = mockS3Send.mock.calls[0]?.[0];
    if (!(s3Command instanceof DeleteObjectsCommand)) {
      throw new Error("expected a DeleteObjectsCommand");
    }
    expect(s3Command.input).toMatchObject({
      Bucket: BUCKET,
      Delete: { Objects: [{ Key: "staging/v1/profile-1/notes/item-1.pdf" }] },
    });

    const update = commands.find((command) => command instanceof UpdateCommand);
    if (!(update instanceof UpdateCommand)) {
      throw new Error("expected an UpdateCommand for purgedAt");
    }
    expect(update.input).toMatchObject({
      TableName: TABLES.SYNC_PROFILES_TABLE,
      Key: PROFILE,
      ExpressionAttributeValues: { ":value0": PURGED_AT },
    });
  });

  it("sends a continuation to the configured queue when the purge reports exhausted", async () => {
    const stagedChanges = Array.from({ length: 1000 }, () => ({
      profileId: PROFILE.profileId,
      seq: "!seq",
    }));
    mockDocSend.mockImplementation((command: unknown) => {
      if (command instanceof GetCommand) {
        return Promise.resolve({ Item: createDeletedProfileRow() });
      }
      if (
        command instanceof QueryCommand &&
        command.input.TableName === TABLES.STAGED_CHANGES_TABLE
      ) {
        return Promise.resolve({ Items: stagedChanges });
      }
      return Promise.resolve({});
    });

    const response = await handler(createEvent());

    expect(response.batchItemFailures).toEqual([]);
    expect(mockSqsSend).toHaveBeenCalledTimes(1);
    const s3Send = mockSqsSend.mock.calls[0]?.[0];
    if (!(s3Send instanceof SendMessageCommand)) {
      throw new Error("expected a SendMessageCommand");
    }
    expect(s3Send.input).toEqual({
      QueueUrl: QUEUE_URL,
      MessageBody: JSON.stringify(PROFILE),
    });
    expect(mockDocSend.mock.calls.map((call) => call[0])).not.toContainEqual(
      expect.any(UpdateCommand),
    );
  });

  it.each([
    ["SYNC_PROFILES_TABLE"],
    ["FILE_RECORDS_TABLE"],
    ["STAGED_PDFS_BUCKET"],
    ["STAGED_CHANGES_TABLE"],
    ["EVENT_LOG_TABLE"],
    ["DELTA_CURSOR_TABLE"],
    ["PROFILE_PURGE_QUEUE_URL"],
  ])("throws naming %s when the variable is unset", (name) => {
    vi.stubEnv(name, "");

    expect(() => handler(createEvent())).toThrow(name);
  });
});
