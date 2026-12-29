import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import type { Logger, SyncProfile } from "@petroglyph/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSsmSend = vi.hoisted(() => vi.fn());
const mockDocSend = vi.hoisted(() => vi.fn());
const mockS3Send = vi.hoisted(() => vi.fn());
const mockSqsSend = vi.hoisted(() => vi.fn());
const mockFetch = vi.hoisted(() => vi.fn());

vi.mock("@aws-sdk/client-ssm", async (importOriginal) => {
  const actual = await importOriginal();
  return Object.assign({}, actual as object, {
    SSMClient: class {
      send = mockSsmSend;
    },
  });
});

vi.mock("@aws-sdk/client-sqs", async (importOriginal) => {
  const actual = await importOriginal();
  return Object.assign({}, actual as object, {
    SQSClient: class {
      send = mockSqsSend;
    },
  });
});

vi.mock("@aws-sdk/lib-dynamodb", async (importOriginal) => {
  const actual = await importOriginal();
  return Object.assign({}, actual as object, {
    DynamoDBDocumentClient: {
      from: () => ({ send: mockDocSend }),
    },
  });
});

vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
  const actual = await importOriginal();
  return Object.assign({}, actual as object, {
    S3Client: class {
      send = mockS3Send;
    },
  });
});

vi.stubGlobal("fetch", mockFetch);

import { buildDeltaRunner } from "./lambda.js";
import { DEFAULT_PAGE_BUDGET } from "./delta/delta-walk.js";
import type { DeltaCursor } from "./delta/delta-cursor-store.js";

/**
 * The real adapter shell reads every table from the environment; these are the
 * staging values, never the legacy defaults the bead deletes. The staged bucket
 * is the fourth required name.
 */
const TABLES = {
  refreshTokens: "petroglyph-refresh-tokens-staging",
  syncProfiles: "petroglyph-sync-profiles-staging",
  eventLog: "petroglyph-event-log-staging",
  deltaTokens: "petroglyph-delta-tokens-staging",
};

const STAGED_BUCKET = "petroglyph-staged-pdfs-staging";
const DELTA_TRIGGER_QUEUE_URL =
  "https://sqs.eu-west-2.amazonaws.com/000000000000/petroglyph-delta-trigger-staging.fifo";
const CONNECTION = { userId: "user-1", provider: "onedrive" };
const DONE_PAGE = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=done";
const deltaPageLink = (pageNumber: number): string =>
  `https://graph.microsoft.com/v1.0/me/drive/root/delta?token=page-${pageNumber}`;
const PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n1 0 obj");

interface DynamoTransactionItem {
  ConditionCheck?: { TableName?: string };
  Put?: { TableName?: string };
  Update?: { TableName?: string };
}

interface DynamoCommand {
  input: { TableName?: string; TransactItems?: DynamoTransactionItem[] };
}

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

function makeTokenRecord(): {
  accessToken: string;
  refreshToken: string;
  expirySeconds: number;
  updatedAt: string;
  reconnectRequired: boolean;
} {
  return {
    accessToken: "access-token",
    refreshToken: "refresh-token",
    expirySeconds: Math.floor(Date.now() / 1000) + 3600,
    updatedAt: "2026-09-29T00:00:00.000Z",
    reconnectRequired: false,
  };
}

function makeProfile(overrides: Partial<SyncProfile> = {}): SyncProfile {
  return {
    profileId: "profile-notes",
    userId: CONNECTION.userId,
    name: "Notes",
    sourceFolderPath: "notes",
    pollingIntervalMinutes: 5,
    enabled: true,
    active: true,
    initialSyncEnabled: true,
    createdAt: "2026-09-29T00:00:00.000Z",
    updatedAt: "2026-09-29T00:00:00.000Z",
    ...overrides,
  };
}

function fileItem(id: string, folder: string): { [key: string]: unknown } {
  return {
    id,
    name: `${id}.pdf`,
    eTag: `etag-${id}`,
    parentReference: { path: `/drive/root:/${folder}` },
    file: { mimeType: "application/pdf" },
  };
}

function deltaResponse(items: { [key: string]: unknown }[]): Response {
  return new Response(
    JSON.stringify({
      value: items,
      "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=next",
    }),
    { status: 200 },
  );
}

function wireDynamo(profiles: SyncProfile[] = [], cursor?: DeltaCursor): void {
  mockDocSend.mockImplementation((command: unknown) => {
    if (command instanceof QueryCommand) {
      return Promise.resolve({ Items: profiles });
    }
    if (command instanceof GetCommand) {
      if (command.input.TableName === TABLES.refreshTokens) {
        return Promise.resolve({ Item: makeTokenRecord() });
      }
      if (command.input.TableName === TABLES.syncProfiles) {
        const key: { userId?: string; profileId?: string } = command.input.Key ?? {};
        return Promise.resolve({
          Item: profiles.find(
            (profile) => profile.userId === key.userId && profile.profileId === key.profileId,
          ),
        });
      }
      if (command.input.TableName === TABLES.deltaTokens && cursor !== undefined) {
        return Promise.resolve({ Item: cursor });
      }
      return Promise.resolve({});
    }
    if (command instanceof PutCommand || command instanceof UpdateCommand) {
      return Promise.resolve({});
    }
    return Promise.resolve({});
  });
}

function wireGraph(items: { [key: string]: unknown }[]): void {
  mockFetch.mockImplementation((url: string) =>
    url.includes("/content")
      ? Promise.resolve(new Response(PDF_BYTES, { status: 200 }))
      : Promise.resolve(deltaResponse(items)),
  );
}

function sentTableNames(): (string | undefined)[] {
  return mockDocSend.mock.calls.flatMap((call) => {
    const input = (call[0] as DynamoCommand).input;
    if (input.TransactItems !== undefined) {
      return input.TransactItems.flatMap((item) => [
        item.ConditionCheck?.TableName,
        item.Put?.TableName,
        item.Update?.TableName,
      ]);
    }
    return [input.TableName];
  });
}

function landedS3Keys(): string[] {
  return mockS3Send.mock.calls.map((call) => (call[0] as { input: { Key: string } }).input.Key);
}

function fetchedUrls(): string[] {
  return mockFetch.mock.calls.map((call) => call[0] as string);
}

describe("adapter lambda composition (buildDeltaRunner)", () => {
  beforeEach(() => {
    mockSsmSend.mockReset().mockResolvedValue({ Parameter: { Value: "ssm-parameter-value" } });
    mockDocSend.mockReset();
    mockS3Send.mockReset().mockResolvedValue({});
    mockSqsSend.mockReset().mockResolvedValue({});
    mockFetch.mockReset();
    vi.stubEnv("TOKEN_VAULTS_TABLE", TABLES.refreshTokens);
    vi.stubEnv("SYNC_PROFILES_TABLE", TABLES.syncProfiles);
    vi.stubEnv("EVENT_LOG_TABLE", TABLES.eventLog);
    vi.stubEnv("DELTA_CURSOR_TABLE", TABLES.deltaTokens);
    vi.stubEnv("STAGED_PDFS_BUCKET", STAGED_BUCKET);
    vi.stubEnv("DELTA_TRIGGER_QUEUE_URL", DELTA_TRIGGER_QUEUE_URL);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads every table name from the environment and uses the built-in graph defaults", async () => {
    wireDynamo([makeProfile()]);
    wireGraph([fileItem("file-1", "notes")]);

    const result = await buildDeltaRunner()(CONNECTION);

    expect(result).toMatchObject({ outcome: "completed", landed: 1 });
    expect(sentTableNames()).toEqual(
      expect.arrayContaining([
        TABLES.refreshTokens,
        TABLES.syncProfiles,
        TABLES.eventLog,
        TABLES.deltaTokens,
      ]),
    );
    const urls = fetchedUrls();
    expect(urls).toContain("https://graph.microsoft.com/v1.0/me/drive/items/file-1/content");
    expect(
      urls.some((url) => url.startsWith("https://graph.microsoft.com/v1.0/me/drive/root/delta")),
    ).toBe(true);
  });

  it("walks only profiles that are both enabled and active", async () => {
    wireDynamo([
      makeProfile({
        profileId: "profile-notes",
        sourceFolderPath: "notes",
        enabled: true,
        active: true,
      }),
      makeProfile({
        profileId: "profile-disabled",
        sourceFolderPath: "disabled",
        enabled: false,
        active: true,
      }),
      makeProfile({
        profileId: "profile-inactive",
        sourceFolderPath: "inactive",
        enabled: true,
        active: false,
      }),
    ]);
    wireGraph([
      fileItem("file-notes", "notes"),
      fileItem("file-disabled", "disabled"),
      fileItem("file-inactive", "inactive"),
    ]);

    const result = await buildDeltaRunner()(CONNECTION);

    expect(result).toMatchObject({ outcome: "completed", landed: 1 });
    expect(landedS3Keys()).toEqual(["staging/v1/profile-notes/notes/file-notes.pdf"]);
  });

  it.each([
    ["TOKEN_VAULTS_TABLE"],
    ["SYNC_PROFILES_TABLE"],
    ["EVENT_LOG_TABLE"],
    ["DELTA_CURSOR_TABLE"],
    ["STAGED_PDFS_BUCKET"],
    ["DELTA_TRIGGER_QUEUE_URL"],
  ])("throws naming %s when the variable is unset", async (name) => {
    vi.stubEnv(name, "");
    wireDynamo();
    wireGraph([]);

    await expect(buildDeltaRunner()(CONNECTION)).rejects.toThrow(name);
  });

  it("walks a multi-page catch-up in one invocation and enqueues no continuation", async () => {
    wireDynamo([makeProfile()]);
    const secondPage = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=page-2";
    mockFetch.mockImplementation((url: string) => {
      if (url.includes("/content")) {
        return Promise.resolve(new Response(PDF_BYTES, { status: 200 }));
      }
      const body = url.includes("token=page-2")
        ? { value: [fileItem("file-2", "notes")], "@odata.deltaLink": DONE_PAGE }
        : { value: [fileItem("file-1", "notes")], "@odata.nextLink": secondPage };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    });

    const result = await buildDeltaRunner()(CONNECTION);

    // Both pages fit the default budgets, so the bell ends the catch-up itself
    // instead of enqueueing a bell that walks the rest of its own drive.
    expect(result).toMatchObject({ outcome: "completed", landed: 2, pagesCompleted: 2 });
    expect(mockSqsSend).not.toHaveBeenCalled();
  });
  it("enqueues one continuation bell on the delta-trigger queue when the page budget defers the walk", async () => {
    wireDynamo([makeProfile()]);
    // One page more than the budget allows, one file a page: the walk must stop
    // at the page boundary and hand the rest of the drive to one continuation.
    const pages = DEFAULT_PAGE_BUDGET + 1;
    mockFetch.mockImplementation((url: string) => {
      if (url.includes("/content")) {
        return Promise.resolve(new Response(PDF_BYTES, { status: 200 }));
      }
      const pageNumber = Number(/token=page-(\d+)/.exec(url)?.[1] ?? "1");
      const items = [fileItem(`file-${pageNumber}`, "notes")];
      const body =
        pageNumber === pages
          ? { value: items, "@odata.deltaLink": DONE_PAGE }
          : { value: items, "@odata.nextLink": deltaPageLink(pageNumber + 1) };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    });

    const result = await buildDeltaRunner()(CONNECTION);

    expect(result).toMatchObject({
      outcome: "completed",
      landed: DEFAULT_PAGE_BUDGET,
      pagesCompleted: DEFAULT_PAGE_BUDGET,
    });
    expect(mockSqsSend).toHaveBeenCalledTimes(1);
    const sent = mockSqsSend.mock.calls[0]?.[0] as {
      input: {
        QueueUrl: string;
        MessageBody: string;
        MessageGroupId: string;
        MessageDeduplicationId: string;
      };
    };
    expect(sent.input.QueueUrl).toBe(DELTA_TRIGGER_QUEUE_URL);
    expect(JSON.parse(sent.input.MessageBody)).toEqual({
      ...CONNECTION,
      profileId: "profile-notes",
      resumeLink: deltaPageLink(DEFAULT_PAGE_BUDGET + 1),
    });
    // A deferred walk leaves the cursor row untouched: the bell carries the
    // resume link instead.
    expect(
      mockDocSend.mock.calls.some(
        (call) =>
          call[0] instanceof UpdateCommand && call[0].input.TableName === TABLES.deltaTokens,
      ),
    ).toBe(false);
    // Same FIFO group as the connection's other bells, so the continuation
    // cannot race the walk it continues.
    expect(sent.input.MessageGroupId).toBe("user-1:onedrive");
    expect(sent.input.MessageDeduplicationId).toMatch(/^[0-9a-f]{64}$/);
  });

  it("passes the logger into the composed runner, so a deferred walk logs WARN and no ERROR", async () => {
    wireDynamo([makeProfile()]);
    const pages = DEFAULT_PAGE_BUDGET + 1;
    mockFetch.mockImplementation((url: string) => {
      if (url.includes("/content")) {
        return Promise.resolve(new Response(PDF_BYTES, { status: 200 }));
      }
      const pageNumber = Number(/token=page-(\d+)/.exec(url)?.[1] ?? "1");
      const items = [fileItem(`file-${pageNumber}`, "notes")];
      const body =
        pageNumber === pages
          ? { value: items, "@odata.deltaLink": DONE_PAGE }
          : { value: items, "@odata.nextLink": deltaPageLink(pageNumber + 1) };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    });
    const log = createLoggerStub();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const result = await buildDeltaRunner({ log })(CONNECTION);

      expect(result).toMatchObject({
        outcome: "completed",
        pagesCompleted: DEFAULT_PAGE_BUDGET,
      });
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("delta walk deferred"));
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("continuation enqueued"));
      expect(log.error).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("walks one profile from a bell covering two and enqueues one continuation naming the other", async () => {
    wireDynamo([
      makeProfile({ profileId: "profile-notes", sourceFolderPath: "notes" }),
      makeProfile({ profileId: "profile-other", sourceFolderPath: "other" }),
    ]);
    wireGraph([fileItem("file-notes", "notes")]);

    const result = await buildDeltaRunner()(CONNECTION);

    expect(result).toMatchObject({ outcome: "completed", landed: 1, pagesRemaining: null });
    expect(landedS3Keys()).toEqual(["staging/v1/profile-notes/notes/file-notes.pdf"]);
    expect(mockSqsSend).toHaveBeenCalledTimes(1);
    let sentQueueUrl: string | undefined;
    let sentBody: string | undefined;
    let sentGroupId: string | undefined;
    for (const call of mockSqsSend.mock.calls) {
      const command: unknown = call[0];
      if (command instanceof SendMessageCommand) {
        sentQueueUrl = command.input.QueueUrl;
        sentBody = command.input.MessageBody;
        sentGroupId = command.input.MessageGroupId;
      }
    }
    expect(sentQueueUrl).toBe(DELTA_TRIGGER_QUEUE_URL);
    expect(sentBody).toBe(JSON.stringify({ ...CONNECTION, profileId: "profile-other" }));
    expect(sentGroupId).toBe("user-1:onedrive");
  });

  it("walks only the profile its continuation names and enqueues nothing", async () => {
    wireDynamo([
      makeProfile({ profileId: "profile-notes", sourceFolderPath: "notes" }),
      makeProfile({ profileId: "profile-other", sourceFolderPath: "other" }),
    ]);
    wireGraph([fileItem("file-other", "other")]);

    const result = await buildDeltaRunner()({ ...CONNECTION, profileId: "profile-other" });

    expect(result).toMatchObject({ outcome: "completed", landed: 1, pagesRemaining: 0 });
    expect(landedS3Keys()).toEqual(["staging/v1/profile-other/other/file-other.pdf"]);
    expect(mockSqsSend).not.toHaveBeenCalled();
  });

  it("resumes a continuation from the bell's resumeLink while the row stays at the old terminal cursor", async () => {
    const oldCursor = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=old-terminal";
    const resumeLink = deltaPageLink(2);
    wireDynamo([makeProfile()], {
      deltaLink: oldCursor,
      updatedAt: "2026-09-29T00:00:00.000Z",
    });
    mockFetch.mockImplementation(() => {
      return Promise.resolve(
        new Response(JSON.stringify({ value: [], "@odata.deltaLink": DONE_PAGE }), { status: 200 }),
      );
    });

    const result = await buildDeltaRunner()({
      ...CONNECTION,
      profileId: "profile-notes",
      resumeLink,
    });

    expect(result).toMatchObject({ outcome: "completed", pagesCompleted: 1 });
    expect(fetchedUrls()).toEqual([resumeLink]);
  });

  it("resumes from a link on a configured non-default Graph origin", async () => {
    vi.stubEnv("GRAPH_BASE_URL", "http://127.0.0.1:4321/v1.0");
    const resumeLink = "http://127.0.0.1:4321/v1.0/me/drive/root/delta?token=page-2";
    wireDynamo([makeProfile()], {
      deltaLink: "http://127.0.0.1:4321/v1.0/me/drive/root/delta?token=old-terminal",
      updatedAt: "2026-09-29T00:00:00.000Z",
    });
    mockFetch.mockImplementation(() => {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            value: [],
            "@odata.deltaLink": "http://127.0.0.1:4321/v1.0/me/drive/root/delta?token=done",
          }),
          { status: 200 },
        ),
      );
    });

    const result = await buildDeltaRunner()({
      ...CONNECTION,
      profileId: "profile-notes",
      resumeLink,
    });

    expect(result).toMatchObject({ outcome: "completed", pagesCompleted: 1 });
    expect(fetchedUrls()).toEqual([resumeLink]);
  });

  it("rejects a foreign-origin resumeLink before resolving tokens or fetching", async () => {
    await expect(
      buildDeltaRunner()({
        ...CONNECTION,
        profileId: "profile-notes",
        resumeLink: "https://attacker.example/collect?token=secret-exfil",
      }),
    ).rejects.toThrow("resumeLink is outside the configured Graph origin");
    expect(mockSsmSend).not.toHaveBeenCalled();
    expect(mockDocSend).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
