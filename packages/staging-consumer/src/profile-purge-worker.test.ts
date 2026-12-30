import { describe, expect, it, vi } from "vitest";
import type { SQSEvent } from "aws-lambda";
import type { SyncProfile } from "@petroglyph/core";
import {
  createProfilePurgeWorkerHandler,
  type ProfilePurgeWorkerDeps,
} from "./profile-purge-worker.js";
import { createSqsRecord } from "./test-support.js";

function createEvent(body: string, messageId = "message-1"): SQSEvent {
  return { Records: [createSqsRecord(body, messageId)] };
}

function createProfileFields(): Omit<SyncProfile, "deletedAt" | "purgedAt"> {
  return {
    userId: "user-1",
    profileId: "profile-1",
    name: "Profile",
    sourceFolderPath: "notes",
    pollingIntervalMinutes: 5,
    enabled: true,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
  };
}

function createDeletedProfile(overrides: Partial<SyncProfile> = {}): SyncProfile {
  return {
    ...createProfileFields(),
    deletedAt: "2026-12-29T00:01:00.000Z",
    ...overrides,
  };
}

function createLiveProfile(overrides: Partial<SyncProfile> = {}): SyncProfile {
  return { ...createProfileFields(), ...overrides };
}

const MESSAGE_BODY = JSON.stringify({ userId: "user-1", profileId: "profile-1" });
const PROFILE = { userId: "user-1", profileId: "profile-1" };

function createHandler(overrides: Partial<ProfilePurgeWorkerDeps> = {}): {
  handler: (event: SQSEvent) => Promise<{ batchItemFailures: { itemIdentifier: string }[] }>;
  readProfile: ReturnType<typeof vi.fn>;
  purge: ReturnType<typeof vi.fn>;
  sendContinuation: ReturnType<typeof vi.fn>;
  markPurged: ReturnType<typeof vi.fn>;
} {
  const readProfile = vi.fn().mockResolvedValue(createDeletedProfile());
  const purge = vi.fn().mockResolvedValue({ status: "complete" });
  const sendContinuation = vi.fn().mockResolvedValue(undefined);
  const markPurged = vi.fn().mockResolvedValue("purged");
  const handler = createProfilePurgeWorkerHandler({
    readProfile,
    purge,
    sendContinuation,
    markPurged,
    log: () => undefined,
    ...overrides,
  });
  return { handler, readProfile, purge, sendContinuation, markPurged };
}

describe("profile purge worker handler", () => {
  it("reads the profile, marks it purged and returns success when the pass completes", async () => {
    const { handler, readProfile, purge, sendContinuation, markPurged } = createHandler();

    const response = await handler(createEvent(MESSAGE_BODY));

    expect(readProfile).toHaveBeenCalledWith(PROFILE);
    expect(purge).toHaveBeenCalledWith(PROFILE);
    expect(sendContinuation).not.toHaveBeenCalled();
    expect(markPurged).toHaveBeenCalledWith(PROFILE);
    expect(response.batchItemFailures).toEqual([]);
  });

  it("enqueues a continuation and returns success when work remains", async () => {
    const purge = vi.fn().mockResolvedValue({ status: "exhausted" });
    const { handler, sendContinuation, markPurged } = createHandler({ purge });

    const response = await handler(createEvent(MESSAGE_BODY));

    expect(sendContinuation).toHaveBeenCalledWith(PROFILE);
    expect(markPurged).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([]);
  });

  it("fails the message when the continuation send fails", async () => {
    const purge = vi.fn().mockResolvedValue({ status: "exhausted" });
    const sendContinuation = vi.fn().mockRejectedValue(new Error("SQS unavailable"));
    const { handler, markPurged } = createHandler({ purge, sendContinuation });

    const response = await handler(createEvent(MESSAGE_BODY, "message-9"));

    expect(markPurged).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-9" }]);
  });

  it("fails the message when the purge pass throws", async () => {
    const purge = vi.fn().mockRejectedValue(new Error("S3 unavailable"));
    const { handler, sendContinuation, markPurged } = createHandler({ purge });

    const response = await handler(createEvent(MESSAGE_BODY, "message-8"));

    expect(sendContinuation).not.toHaveBeenCalled();
    expect(markPurged).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-8" }]);
  });

  it("fails the message when the profile read throws", async () => {
    const readProfile = vi.fn().mockRejectedValue(new Error("DynamoDB unavailable"));
    const { handler, purge } = createHandler({ readProfile });

    const response = await handler(createEvent(MESSAGE_BODY, "message-10"));

    expect(purge).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-10" }]);
  });

  it("does not purge a missing profile and fails the message", async () => {
    const readProfile = vi.fn().mockResolvedValue(null);
    const { handler, purge, sendContinuation, markPurged } = createHandler({ readProfile });

    const response = await handler(createEvent(MESSAGE_BODY, "message-11"));

    expect(purge).not.toHaveBeenCalled();
    expect(sendContinuation).not.toHaveBeenCalled();
    expect(markPurged).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-11" }]);
  });

  it("does not purge a live profile and fails the message", async () => {
    const readProfile = vi.fn().mockResolvedValue(createLiveProfile());
    const { handler, purge, sendContinuation, markPurged } = createHandler({ readProfile });

    const response = await handler(createEvent(MESSAGE_BODY, "message-12"));

    expect(purge).not.toHaveBeenCalled();
    expect(sendContinuation).not.toHaveBeenCalled();
    expect(markPurged).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-12" }]);
  });

  it("treats an already-purged profile as a completed duplicate delivery", async () => {
    const markPurged = vi.fn().mockResolvedValue("already-purged");
    const { handler } = createHandler({ markPurged });

    const response = await handler(createEvent(MESSAGE_BODY));

    expect(markPurged).toHaveBeenCalledWith(PROFILE);
    expect(response.batchItemFailures).toEqual([]);
  });

  it("fails the message when markProfilePurged rejects", async () => {
    const markPurged = vi.fn().mockRejectedValue(new Error("DynamoDB unavailable"));
    const { handler, sendContinuation } = createHandler({ markPurged });

    const response = await handler(createEvent(MESSAGE_BODY, "message-13"));

    expect(sendContinuation).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-13" }]);
  });

  it("fails the message when markProfilePurged reports a missing row", async () => {
    const markPurged = vi.fn().mockResolvedValue("missing");
    const { handler } = createHandler({ markPurged });

    const response = await handler(createEvent(MESSAGE_BODY, "message-7"));

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-7" }]);
  });

  it("fails the message when markProfilePurged reports the profile is not deleted", async () => {
    const markPurged = vi.fn().mockResolvedValue("not-deleted");
    const { handler } = createHandler({ markPurged });

    const response = await handler(createEvent(MESSAGE_BODY, "message-6"));

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-6" }]);
  });

  it("fails a malformed message without invoking the purge", async () => {
    const { handler, readProfile, purge } = createHandler();

    const response = await handler(createEvent("not json", "message-5"));

    expect(readProfile).not.toHaveBeenCalled();
    expect(purge).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-5" }]);
  });

  it("fails a message whose body does not match the purge message schema", async () => {
    const { handler, readProfile, purge } = createHandler();

    const response = await handler(
      createEvent(JSON.stringify({ userId: "user-1", profileId: "" }), "message-4"),
    );

    expect(readProfile).not.toHaveBeenCalled();
    expect(purge).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-4" }]);
  });

  it("fails a message that omits userId without invoking the purge", async () => {
    const { handler, readProfile, purge } = createHandler();

    const response = await handler(
      createEvent(JSON.stringify({ profileId: "profile-1" }), "message-14"),
    );

    expect(readProfile).not.toHaveBeenCalled();
    expect(purge).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-14" }]);
  });

  it("processes a batch independently and reports only the failed message", async () => {
    const purge = vi
      .fn()
      .mockImplementation((profile: { profileId: string }) =>
        profile.profileId === "bad"
          ? Promise.reject(new Error("S3 unavailable"))
          : Promise.resolve({ status: "complete" }),
      );
    const { handler, markPurged } = createHandler({ purge });

    const response = await handler({
      Records: [
        createSqsRecord(JSON.stringify({ userId: "user-1", profileId: "good" }), "message-1"),
        createSqsRecord(JSON.stringify({ userId: "user-1", profileId: "bad" }), "message-2"),
      ],
    });

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-2" }]);
    expect(markPurged).toHaveBeenCalledTimes(1);
    expect(markPurged).toHaveBeenCalledWith({ userId: "user-1", profileId: "good" });
  });
});
