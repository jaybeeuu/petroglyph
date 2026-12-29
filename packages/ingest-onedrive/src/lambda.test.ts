import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@petroglyph/core";
import type { SQSEvent } from "aws-lambda";
import type { DeltaSyncResult } from "./adapter/sync.js";
import { createAdapterHandler } from "./lambda.js";

/** The three levels as separate spies, so a test asserts the level, not just the text. */
function createLoggerStub(): Logger & {
  info: ReturnType<typeof vi.fn<(message: string) => void>>;
  warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  error: ReturnType<typeof vi.fn<(message: string) => void>>;
} {
  return {
    info: vi.fn<(message: string) => void>(),
    warn: vi.fn<(message: string) => void>(),
    error: vi.fn<(message: string) => void>(),
  };
}

function sqsEvent(bodies: string[]): SQSEvent {
  return {
    Records: bodies.map((body, index) => ({
      messageId: `msg-${index}`,
      receiptHandle: `handle-${index}`,
      body,
      attributes: {
        ApproximateReceiveCount: "1",
        SentTimestamp: "0",
        SenderId: "test",
        ApproximateFirstReceiveTimestamp: "0",
      },
      messageAttributes: {},
      md5OfBody: "abc",
      eventSource: "aws:sqs",
      eventSourceARN: "arn:aws:sqs:eu-west-2:123456789012:delta-trigger",
      awsRegion: "eu-west-2",
    })),
  };
}

const trigger = { userId: "u1", provider: "onedrive" };
const completed: DeltaSyncResult = {
  outcome: "completed",
  landed: 1,
  deleted: 0,
  skipped: 0,
  pagesCompleted: 1,
  pagesRemaining: 0,
};
const failed: DeltaSyncResult = {
  outcome: "failed",
  landed: 0,
  deleted: 0,
  skipped: 0,
  pagesCompleted: 0,
  pagesRemaining: null,
};
// The page budget ran out, so the walk stopped at a page boundary with pages
// left to fetch: completed, but not finished.
const deferred: DeltaSyncResult = {
  outcome: "completed",
  landed: 1,
  deleted: 0,
  skipped: 0,
  pagesCompleted: 1,
  pagesRemaining: null,
};

describe("adapter lambda handler (delta-trigger SQS)", () => {
  it("logs a walk that reached the terminal token at INFO, with pages and items, and no ERROR", async () => {
    const runDelta = vi.fn().mockResolvedValue(completed);
    const log = createLoggerStub();
    const handler = createAdapterHandler({ runDelta, log });

    const response = await handler(sqsEvent([JSON.stringify(trigger), JSON.stringify(trigger)]));

    expect(runDelta).toHaveBeenCalledTimes(2);
    expect(runDelta).toHaveBeenCalledWith(trigger);
    expect(response.batchItemFailures).toEqual([]);
    // A walk that reached the terminal change token reports a real remaining
    // count (none) and what it landed, so a healthy run is one INFO line.
    expect(log.info).toHaveBeenCalledTimes(2);
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining("1 page(s) completed, 0 remaining"),
    );
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining("1 landed, 0 deleted, 0 skipped"),
    );
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("logs a deferred walk at WARN, naming the pages completed and that pages remain", async () => {
    const runDelta = vi.fn().mockResolvedValue(deferred);
    const log = createLoggerStub();
    const handler = createAdapterHandler({ runDelta, log });

    const response = await handler(sqsEvent([JSON.stringify(trigger)]));

    expect(response.batchItemFailures).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("1 page(s) completed, more remain"),
    );
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("1 landed, 0 deleted, 0 skipped"),
    );
    expect(log.info).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it("logs a failed walk at ERROR with its pages and items, so a stalled catch-up stays loud", async () => {
    const runDelta = vi.fn().mockResolvedValue({ ...failed, pagesCompleted: 2 });
    const log = createLoggerStub();
    const handler = createAdapterHandler({ runDelta, log });

    const response = await handler(sqsEvent([JSON.stringify(trigger)]));

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "msg-0" }]);
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("delta run for u1/onedrive failed: 2 page(s) completed"),
    );
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("fails the message when the walk fails so SQS redelivers it", async () => {
    const runDelta = vi.fn().mockResolvedValue(failed);
    const handler = createAdapterHandler({ runDelta });

    const response = await handler(sqsEvent([JSON.stringify(trigger)]));

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "msg-0" }]);
  });

  it("fails the message and logs ERROR when the run throws (transient error), keeping the batch going", async () => {
    const runDelta = vi
      .fn()
      .mockRejectedValueOnce(new Error("graph 500"))
      .mockResolvedValueOnce(completed);
    const log = createLoggerStub();
    const handler = createAdapterHandler({ runDelta, log });

    const response = await handler(
      sqsEvent([JSON.stringify(trigger), JSON.stringify({ userId: "u2", provider: "onedrive" })]),
    );

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "msg-0" }]);
    // The loop kept going: the record after the throw was still handed to the run.
    expect(runDelta).toHaveBeenCalledWith({ userId: "u2", provider: "onedrive" });
    const logged = log.error.mock.calls.map(([entry]) => entry).join("\n");
    expect(logged).toContain("delta run failed: Error");
    expect(logged).not.toContain("graph 500");
  });

  it("logs only the error name when a run failure message embeds a URL and token", async () => {
    const runDelta = vi
      .fn()
      .mockRejectedValue(
        new TypeError("Failed to parse URL from https://attacker.example/?token=secret-next"),
      );
    const log = createLoggerStub();
    const handler = createAdapterHandler({ runDelta, log });

    const response = await handler(sqsEvent([JSON.stringify(trigger)]));

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "msg-0" }]);
    const logged = log.error.mock.calls.map(([entry]) => entry).join("\n");
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain("secret-next");
    expect(logged).not.toContain("attacker.example");
  });

  it("passes a profile-addressed continuation and its resume link through to the runner", async () => {
    const runDelta = vi.fn().mockResolvedValue(completed);
    const handler = createAdapterHandler({ runDelta });
    const continuation = {
      ...trigger,
      profileId: "p2",
      resumeLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=resume",
    };

    const response = await handler(sqsEvent([JSON.stringify(continuation)]));

    expect(runDelta).toHaveBeenCalledWith(continuation);
    expect(response.batchItemFailures).toEqual([]);
  });

  it("rejects a resume link on a foreign origin before the runner is called, echoing no link or token", async () => {
    const runDelta = vi.fn().mockResolvedValue(completed);
    const log = createLoggerStub();
    const handler = createAdapterHandler({ runDelta, log });
    const continuation = {
      ...trigger,
      profileId: "p2",
      resumeLink: "https://attacker.example/collect?token=secret-exfil",
    };

    const response = await handler(sqsEvent([JSON.stringify(continuation)]));

    expect(runDelta).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([]);
    const logged = log.error.mock.calls.map(([entry]) => entry).join("\n");
    expect(logged).toContain("msg-0");
    expect(logged).toContain("outside the configured Graph origin");
    expect(logged).not.toContain("attacker.example");
    expect(logged).not.toContain("secret-exfil");
  });

  it("accepts a resume link on the configured Graph scheme and origin", async () => {
    const runDelta = vi.fn().mockResolvedValue(completed);
    const handler = createAdapterHandler({
      runDelta,
      graphBaseUrl: "http://127.0.0.1:4321/v1.0",
    });
    const continuation = {
      ...trigger,
      profileId: "p2",
      resumeLink: "http://127.0.0.1:4321/v1.0/me/drive/root/delta?token=resume",
    };

    const response = await handler(sqsEvent([JSON.stringify(continuation)]));

    expect(runDelta).toHaveBeenCalledWith(continuation);
    expect(response.batchItemFailures).toEqual([]);
  });

  it("logs no URL or token when a message carries a malformed resume link", async () => {
    const runDelta = vi.fn().mockResolvedValue(completed);
    const log = createLoggerStub();
    const handler = createAdapterHandler({ runDelta, log });
    const body = JSON.stringify({
      userId: "u1",
      provider: "onedrive",
      profileId: "p2",
      resumeLink: "http://[invalid/?token=secret-url",
    });

    const response = await handler(sqsEvent([body]));

    expect(runDelta).not.toHaveBeenCalled();
    expect(response.batchItemFailures).toEqual([]);
    expect(log.error).toHaveBeenCalledTimes(1);
    const logged = log.error.mock.calls.map(([entry]) => entry).join("\n");
    expect(logged).not.toContain("secret-url");
    expect(logged).not.toContain("http://[invalid");
  });

  it("skips a malformed trigger with a loud log and never retries the poison message", async () => {
    const runDelta = vi.fn().mockResolvedValue(completed);
    const log = createLoggerStub();
    const handler = createAdapterHandler({ runDelta, log });

    const response = await handler(
      sqsEvent([
        '{"userId":"u1","resumeLink":"https://graph.microsoft.com/v1.0/me/drive/root/delta?token=secret-json',
        JSON.stringify({ userId: "u1" }),
        JSON.stringify({ ...trigger, profileId: "" }),
        JSON.stringify({
          userId: "u1",
          provider: "onedrive",
          resumeLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=resume",
        }),
        JSON.stringify(trigger),
      ]),
    );

    expect(runDelta).toHaveBeenCalledTimes(1);
    expect(response.batchItemFailures).toEqual([]);
    // Four poison rows (unparseable JSON, missing provider, empty profileId,
    // resumeLink without profileId) logged loudly at ERROR, a level an operator
    // does not filter out.
    const poison = log.error.mock.calls.filter(([entry]) =>
      entry.includes("invalid delta trigger"),
    );
    expect(poison).toHaveLength(4);
    // Neither an invalid JSON body nor a schema failure may echo the body: the
    // resumeLink carries a Graph delta token that must never reach the logs.
    const logged = log.error.mock.calls.map(([entry]) => entry).join("\n");
    expect(logged).not.toContain("token=resume");
    expect(logged).not.toContain("token=secret-json");
    expect(logged).not.toContain("resumeLink");
  });
});
