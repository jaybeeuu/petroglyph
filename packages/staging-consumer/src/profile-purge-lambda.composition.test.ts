import { SendMessageCommand } from "@aws-sdk/client-sqs";
import type { DynamoDBRecord, DynamoDBStreamEvent } from "aws-lambda";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSqsSend = vi.hoisted(() => vi.fn<(command: unknown) => Promise<unknown>>());
const mockSqsCtor = vi.hoisted(() => vi.fn<(options: unknown) => void>());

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

import { handler } from "./profile-purge-lambda.js";

const QUEUE_URL = "https://sqs.eu-west-2.amazonaws.com/000000000000/petroglyph-profile-purge-qa";
const PROFILE = { userId: "user-1", profileId: "profile-1" };

function createDeletionRecord(sequenceNumber: string): DynamoDBRecord {
  return {
    eventID: `event-${sequenceNumber}`,
    eventName: "MODIFY",
    eventVersion: "1.1",
    eventSource: "aws:dynamodb",
    awsRegion: "eu-west-2",
    dynamodb: {
      ApproximateCreationDateTime: 1_700_000_000,
      SequenceNumber: sequenceNumber,
      SizeBytes: 100,
      StreamViewType: "NEW_AND_OLD_IMAGES",
      NewImage: {
        userId: { S: PROFILE.userId },
        profileId: { S: PROFILE.profileId },
        deletedAt: { S: "2026-12-29T00:01:00.000Z" },
      },
      OldImage: {
        userId: { S: PROFILE.userId },
        profileId: { S: PROFILE.profileId },
      },
    },
    eventSourceARN: "arn:aws:dynamodb:eu-west-2:000000000000:table/sync-profiles/stream/x",
  };
}

function createEvent(records: DynamoDBRecord[]): DynamoDBStreamEvent {
  return { Records: records };
}

describe("profile purge stream lambda composition", () => {
  beforeEach(() => {
    mockSqsSend.mockReset().mockResolvedValue({});
    mockSqsCtor.mockReset();
    vi.stubEnv("PROFILE_PURGE_QUEUE_URL", QUEUE_URL);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends a purge message to the configured queue for a deletion transition", async () => {
    const response = await handler(createEvent([createDeletionRecord("41")]));

    expect(response.batchItemFailures).toEqual([]);
    expect(mockSqsSend).toHaveBeenCalledTimes(1);
    const command = mockSqsSend.mock.calls[0]?.[0];
    if (!(command instanceof SendMessageCommand)) {
      throw new Error("expected a SendMessageCommand");
    }
    expect(command.input).toEqual({
      QueueUrl: QUEUE_URL,
      MessageBody: JSON.stringify(PROFILE),
    });
  });

  it("sends nothing for a record that is not a deletion transition", async () => {
    const record = createDeletionRecord("42");
    record.eventName = "INSERT";

    const response = await handler(createEvent([record]));

    expect(response.batchItemFailures).toEqual([]);
    expect(mockSqsSend).not.toHaveBeenCalled();
  });

  it("throws naming PROFILE_PURGE_QUEUE_URL when the variable is unset", () => {
    vi.stubEnv("PROFILE_PURGE_QUEUE_URL", "");

    expect(() => handler(createEvent([createDeletionRecord("43")]))).toThrow(
      "PROFILE_PURGE_QUEUE_URL",
    );
  });
});
