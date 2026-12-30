import { describe, expect, it, vi } from "vitest";
import type { SQSEvent } from "aws-lambda";
import { createProfilePurgeWorkerHandler } from "./profile-purge-worker.js";
import { createSqsRecord } from "./test-support.js";

function createEvent(body: string, messageId = "message-1"): SQSEvent {
  return { Records: [createSqsRecord(body, messageId)] };
}

const MESSAGE_BODY = JSON.stringify({ userId: "user-1", profileId: "profile-1" });
const PROFILE = { userId: "user-1", profileId: "profile-1" };

describe("profile purge worker handler", () => {
  it("marks the profile purged and returns success when the pass completes", async () => {
    const purge = vi.fn().mockResolvedValue({ status: "complete" });
    const sendContinuation = vi.fn().mockResolvedValue(undefined);
    const markPurged = vi.fn().mockResolvedValue("purged");
    const handler = createProfilePurgeWorkerHandler({
      purge,
      sendContinuation,
      markPurged,
      log: () => undefined,
    });

    const response = await handler(createEvent(MESSAGE_BODY));

    expect(purge).toHaveBeenCalledWith(PROFILE);
    expect(sendContinuation).not.toHaveBeenCalled();
    expect(markPurged).toHaveBeenCalledWith(PROFILE);
    expect(response.batchItemFailures).toEqual([]);
  });

  it("enqueues a continuation and returns success when work remains", async () => {
    const purge = vi.fn().mockResolvedValue({ status: "exhausted" });
    const sendContinuation = vi.fn().mockResolvedValue(undefined);
    const markPurged = vi.fn().mockResolvedValue("purged");
    const handler = createProfilePurgeWorkerHandler({
      purge,
      sendContinuation,
      markPurged,
      log: () => undefined,
    });

    const response = await handler(createEvent(MESSAGE_BODY));

    expect(sendContinuation).toHaveBeenCalledWith(PROFILE);
    expect(markPurged).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([]);
  });

  it("fails the message when the continuation send fails", async () => {
    const purge = vi.fn().mockResolvedValue({ status: "exhausted" });
    const sendContinuation = vi.fn().mockRejectedValue(new Error("SQS unavailable"));
    const markPurged = vi.fn().mockResolvedValue("purged");
    const handler = createProfilePurgeWorkerHandler({
      purge,
      sendContinuation,
      markPurged,
      log: () => undefined,
    });

    const response = await handler(createEvent(MESSAGE_BODY, "message-9"));

    expect(markPurged).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-9" }]);
  });

  it("fails the message when the purge pass throws", async () => {
    const purge = vi.fn().mockRejectedValue(new Error("S3 unavailable"));
    const sendContinuation = vi.fn().mockResolvedValue(undefined);
    const markPurged = vi.fn().mockResolvedValue("purged");
    const handler = createProfilePurgeWorkerHandler({
      purge,
      sendContinuation,
      markPurged,
      log: () => undefined,
    });

    const response = await handler(createEvent(MESSAGE_BODY, "message-8"));

    expect(sendContinuation).not.toHaveBeenCalled();
    expect(markPurged).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-8" }]);
  });

  it("treats an already-purged profile as a completed duplicate delivery", async () => {
    const purge = vi.fn().mockResolvedValue({ status: "complete" });
    const sendContinuation = vi.fn().mockResolvedValue(undefined);
    const markPurged = vi.fn().mockResolvedValue("already-purged");
    const handler = createProfilePurgeWorkerHandler({
      purge,
      sendContinuation,
      markPurged,
      log: () => undefined,
    });

    const response = await handler(createEvent(MESSAGE_BODY));

    expect(markPurged).toHaveBeenCalledWith(PROFILE);
    expect(response.batchItemFailures).toEqual([]);
  });

  it("fails the message when markProfilePurged reports a missing row", async () => {
    const purge = vi.fn().mockResolvedValue({ status: "complete" });
    const sendContinuation = vi.fn().mockResolvedValue(undefined);
    const markPurged = vi.fn().mockResolvedValue("missing");
    const handler = createProfilePurgeWorkerHandler({
      purge,
      sendContinuation,
      markPurged,
      log: () => undefined,
    });

    const response = await handler(createEvent(MESSAGE_BODY, "message-7"));

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-7" }]);
  });

  it("fails the message when markProfilePurged reports the profile is not deleted", async () => {
    const purge = vi.fn().mockResolvedValue({ status: "complete" });
    const sendContinuation = vi.fn().mockResolvedValue(undefined);
    const markPurged = vi.fn().mockResolvedValue("not-deleted");
    const handler = createProfilePurgeWorkerHandler({
      purge,
      sendContinuation,
      markPurged,
      log: () => undefined,
    });

    const response = await handler(createEvent(MESSAGE_BODY, "message-6"));

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-6" }]);
  });

  it("fails a malformed message without invoking the purge", async () => {
    const purge = vi.fn().mockResolvedValue({ status: "complete" });
    const sendContinuation = vi.fn().mockResolvedValue(undefined);
    const markPurged = vi.fn().mockResolvedValue("purged");
    const handler = createProfilePurgeWorkerHandler({
      purge,
      sendContinuation,
      markPurged,
      log: () => undefined,
    });

    const response = await handler(createEvent("not json", "message-5"));

    expect(purge).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-5" }]);
  });

  it("fails a message whose body does not match the purge message schema", async () => {
    const purge = vi.fn().mockResolvedValue({ status: "complete" });
    const sendContinuation = vi.fn().mockResolvedValue(undefined);
    const markPurged = vi.fn().mockResolvedValue("purged");
    const handler = createProfilePurgeWorkerHandler({
      purge,
      sendContinuation,
      markPurged,
      log: () => undefined,
    });

    const response = await handler(
      createEvent(JSON.stringify({ userId: "user-1", profileId: "" }), "message-4"),
    );

    expect(purge).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-4" }]);
  });

  it("processes a batch independently and reports only the failed message", async () => {
    const purge = vi
      .fn()
      .mockImplementation((profile: { profileId: string }) =>
        profile.profileId === "bad"
          ? Promise.reject(new Error("S3 unavailable"))
          : Promise.resolve({ status: "complete" }),
      );
    const sendContinuation = vi.fn().mockResolvedValue(undefined);
    const markPurged = vi.fn().mockResolvedValue("purged");
    const handler = createProfilePurgeWorkerHandler({
      purge,
      sendContinuation,
      markPurged,
      log: () => undefined,
    });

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
