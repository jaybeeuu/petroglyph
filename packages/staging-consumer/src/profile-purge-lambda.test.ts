import { describe, expect, it, vi } from "vitest";
import type { DynamoDBRecord, DynamoDBStreamEvent } from "aws-lambda";
import { createProfilePurgeHandler } from "./profile-purge-lambda.js";

function createStreamRecord(options: {
  eventName: "INSERT" | "MODIFY" | "REMOVE";
  sequenceNumber?: string;
  newImage?: { [attribute: string]: { S: string } };
  oldImage?: { [attribute: string]: { S: string } };
}): DynamoDBRecord {
  return {
    eventID: `event-${options.sequenceNumber ?? "missing"}`,
    eventName: options.eventName,
    eventVersion: "1.1",
    eventSource: "aws:dynamodb",
    awsRegion: "eu-west-2",
    dynamodb: {
      ApproximateCreationDateTime: 1_700_000_000,
      ...(options.sequenceNumber === undefined ? {} : { SequenceNumber: options.sequenceNumber }),
      SizeBytes: 100,
      StreamViewType: "NEW_AND_OLD_IMAGES",
      ...(options.newImage === undefined ? {} : { NewImage: options.newImage }),
      ...(options.oldImage === undefined ? {} : { OldImage: options.oldImage }),
    },
    eventSourceARN: "arn:aws:dynamodb:eu-west-2:000000000000:table/sync-profiles/stream/x",
  };
}

function createStreamEvent(records: DynamoDBRecord[]): DynamoDBStreamEvent {
  return { Records: records };
}

/** A profile row image, with deletedAt present only when the test asks for it. */
function profileImage(deletedAt?: string): { [attribute: string]: { S: string } } {
  return {
    userId: { S: "user-1" },
    profileId: { S: "profile-1" },
    name: { S: "A profile" },
    ...(deletedAt === undefined ? {} : { deletedAt: { S: deletedAt } }),
  };
}

describe("profile purge stream handler", () => {
  const PROFILE = { userId: "user-1", profileId: "profile-1" };

  it("enqueues one purge message for a deletion transition and acknowledges the record", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const handler = createProfilePurgeHandler({ enqueue, log: () => undefined });

    const response = await handler(
      createStreamEvent([
        createStreamRecord({
          eventName: "MODIFY",
          sequenceNumber: "1",
          oldImage: profileImage(),
          newImage: profileImage("2024-05-05T00:00:00.000Z"),
        }),
      ]),
    );

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(PROFILE);
    expect(response.batchItemFailures).toEqual([]);
  });

  it("does not enqueue on a rename of a live profile", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const handler = createProfilePurgeHandler({ enqueue, log: () => undefined });

    const response = await handler(
      createStreamEvent([
        createStreamRecord({
          eventName: "MODIFY",
          sequenceNumber: "1",
          oldImage: profileImage(),
          newImage: { ...profileImage(), name: { S: "Renamed" } },
        }),
      ]),
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([]);
  });

  it("does not enqueue on an edit of a live profile that leaves deletedAt unset", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const handler = createProfilePurgeHandler({ enqueue, log: () => undefined });

    const response = await handler(
      createStreamEvent([
        createStreamRecord({
          eventName: "MODIFY",
          sequenceNumber: "1",
          oldImage: profileImage(),
          newImage: { ...profileImage(), sourceFolderPath: { S: "other" } },
        }),
      ]),
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([]);
  });

  it("does not enqueue on a later change to an already-deleted profile", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const handler = createProfilePurgeHandler({ enqueue, log: () => undefined });

    const response = await handler(
      createStreamEvent([
        createStreamRecord({
          eventName: "MODIFY",
          sequenceNumber: "2",
          oldImage: profileImage("2024-05-05T00:00:00.000Z"),
          newImage: { ...profileImage("2024-05-05T00:00:00.000Z"), name: { S: "Renamed" } },
        }),
      ]),
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([]);
  });

  it("ignores an INSERT of a profile row", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const handler = createProfilePurgeHandler({ enqueue, log: () => undefined });

    const response = await handler(
      createStreamEvent([
        createStreamRecord({ eventName: "INSERT", sequenceNumber: "1", newImage: profileImage() }),
      ]),
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([]);
  });

  it("ignores a REMOVE of a profile row", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const handler = createProfilePurgeHandler({ enqueue, log: () => undefined });

    const response = await handler(
      createStreamEvent([
        createStreamRecord({
          eventName: "REMOVE",
          sequenceNumber: "2",
          oldImage: profileImage("2024-05-05T00:00:00.000Z"),
        }),
      ]),
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([]);
  });

  it("skips a record whose image carries no usable profileId", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const handler = createProfilePurgeHandler({ enqueue, log: () => undefined });

    const response = await handler(
      createStreamEvent([
        createStreamRecord({
          eventName: "MODIFY",
          sequenceNumber: "1",
          oldImage: profileImage(),
          newImage: { deletedAt: { S: "2024-05-05T00:00:00.000Z" } },
        }),
      ]),
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([]);
  });

  it("does not enqueue when OldImage is missing or unparseable (fails closed)", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const handler = createProfilePurgeHandler({ enqueue, log: () => undefined });

    const response = await handler(
      createStreamEvent([
        createStreamRecord({
          eventName: "MODIFY",
          sequenceNumber: "1",
          newImage: profileImage("2024-05-05T00:00:00.000Z"),
        }),
        createStreamRecord({
          eventName: "MODIFY",
          sequenceNumber: "2",
          oldImage: { userId: { S: "user-1" } },
          newImage: profileImage("2024-05-05T00:00:00.000Z"),
        }),
      ]),
    );

    expect(enqueue).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([]);
  });

  it("acknowledges a record when the enqueue fails and the record has no sequence number", async () => {
    const enqueue = vi.fn().mockRejectedValue(new Error("SQS unavailable"));
    const handler = createProfilePurgeHandler({ enqueue, log: () => undefined });

    const response = await handler(
      createStreamEvent([
        createStreamRecord({
          eventName: "MODIFY",
          oldImage: profileImage(),
          newImage: profileImage("2024-05-05T00:00:00.000Z"),
        }),
      ]),
    );

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(response.batchItemFailures).toEqual([]);
  });

  it("fails the stream record for retry when the enqueue fails, leaving the rest acknowledged", async () => {
    const enqueue = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("SQS unavailable"));
    const handler = createProfilePurgeHandler({ enqueue, log: () => undefined });

    const response = await handler(
      createStreamEvent([
        createStreamRecord({
          eventName: "MODIFY",
          sequenceNumber: "41",
          oldImage: profileImage(),
          newImage: profileImage("2024-05-05T00:00:00.000Z"),
        }),
        createStreamRecord({
          eventName: "MODIFY",
          sequenceNumber: "42",
          oldImage: profileImage(),
          newImage: profileImage("2024-05-05T00:00:00.000Z"),
        }),
      ]),
    );

    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "42" }]);
  });
});
