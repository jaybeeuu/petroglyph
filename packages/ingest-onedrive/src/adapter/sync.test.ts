import { describe, expect, it, vi } from "vitest";
import type { CloudEvent, EventLogWriter } from "@petroglyph/events";
import type { StagedObjectStore, StagedObjectStorePutResult } from "@petroglyph/staging-contracts";
import type { DeltaCursor, DeltaCursorStore } from "../delta/delta-cursor-store.js";
import type { GraphClient } from "../tokens/graph-client.js";
import { createLoggerStub } from "../test-support.js";
import { runDeltaSync, type DeltaContinuation } from "./sync.js";

const INITIAL_URL = "https://graph.microsoft.com/v1.0/me/drive/root/delta?$select=id,name";
const DELTA_LINK = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=done";

const pdfBytes = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\n%%EOF");
const nonPdfBytes = new TextEncoder().encode("this is not a pdf");

const profile = { profileId: "p1", rootPath: "notes" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function scriptedClient(items: unknown[]): {
  client: GraphClient;
  paths: string[];
} {
  const paths: string[] = [];
  const client: GraphClient = {
    request(path) {
      paths.push(path);
      if (path.startsWith("/me/drive/items/")) {
        const itemId = path.split("/").at(-2);
        return Promise.resolve(
          new Response(itemId === "item-4" ? nonPdfBytes : pdfBytes, { status: 200 }),
        );
      }
      if (path.startsWith(INITIAL_URL)) {
        return Promise.resolve(jsonResponse({ value: items, "@odata.deltaLink": DELTA_LINK }));
      }
      return Promise.resolve(jsonResponse({ value: [] }));
    },
  };
  return { client, paths };
}

function typedStagedObjectStore(overrides: Partial<StagedObjectStore> = {}): StagedObjectStore {
  return {
    put: () => Promise.resolve({ versionId: "v1" }),
    get: () => Promise.resolve(null),
    delete: () => Promise.resolve(),
    deleteMany: () => Promise.resolve(),
    presignGet: () => Promise.resolve("https://presigned.example.com/url"),
    ...overrides,
  };
}

function typedEventLog(overrides: Partial<EventLogWriter> = {}): EventLogWriter {
  return {
    putIfAbsent: () => Promise.resolve(true),
    ...overrides,
  };
}

type ReadCursor = (profileId: string) => Promise<DeltaCursor | null>;
type WriteCursor = (
  profileId: string,
  cursor: DeltaCursor,
  guard?: Parameters<DeltaCursorStore["write"]>[2],
) => Promise<void>;
type ClearCursor = (profileId: string) => Promise<void>;

interface DeltaCursorFake extends DeltaCursorStore {
  read: ReturnType<typeof vi.fn<ReadCursor>>;
  write: ReturnType<typeof vi.fn<WriteCursor>>;
  clear: ReturnType<typeof vi.fn<ClearCursor>>;
}

function makeHarness(deltaItems: unknown[]): {
  client: GraphClient;
  store: StagedObjectStore;
  puts: string[];
  eventLog: EventLogWriter;
  putIfAbsent: ReturnType<typeof vi.fn<(document: CloudEvent<unknown>) => Promise<boolean>>>;
  documents: CloudEvent<unknown>[];
  deltaCursor: DeltaCursorFake;
  deltaCursorStore: DeltaCursorStore;
  continuations: DeltaContinuation[];
  log: ReturnType<typeof createLoggerStub>;
  run(): Promise<Awaited<ReturnType<typeof runDeltaSync>>>;
} {
  const { client } = scriptedClient(deltaItems);
  const puts: string[] = [];
  const put = vi
    .fn<
      (
        key: string,
        body: Uint8Array,
        options: { contentType?: string },
      ) => Promise<StagedObjectStorePutResult>
    >()
    .mockImplementation((key) => {
      puts.push(key);
      return Promise.resolve({ versionId: "v1" });
    });
  const store = typedStagedObjectStore({ put });

  const documents: CloudEvent<unknown>[] = [];
  const putIfAbsent = vi
    .fn<(document: CloudEvent<unknown>) => Promise<boolean>>()
    .mockImplementation((document) => {
      documents.push(document);
      return Promise.resolve(true);
    });
  const eventLog = typedEventLog({ putIfAbsent });

  const deltaCursor = makeDeltaCursorStore();
  const continuations: DeltaContinuation[] = [];
  const log = createLoggerStub();

  return {
    client,
    store,
    puts,
    eventLog,
    putIfAbsent,
    documents,
    deltaCursor,
    deltaCursorStore: deltaCursor,
    continuations,
    log,
    run() {
      return runDeltaSync({
        client,
        store,
        eventLog,
        deltaCursorStore: deltaCursor,
        connection: { userId: "u1", provider: "onedrive" },
        profiles: [profile],
        initialUrl: INITIAL_URL,
        log,
        requestContinuation: (continuation) => {
          continuations.push(continuation);
          return Promise.resolve();
        },
      });
    },
  };
}

function makeDeltaCursorStore(initial: { [profileId: string]: DeltaCursor } = {}): DeltaCursorFake {
  const cursors = new Map<string, DeltaCursor>(Object.entries(initial));
  return {
    read: vi
      .fn<ReadCursor>()
      .mockImplementation((profileId) => Promise.resolve(cursors.get(profileId) ?? null)),
    write: vi.fn<WriteCursor>().mockImplementation((profileId, cursor) => {
      cursors.set(profileId, { ...cursor });
      return Promise.resolve();
    }),
    clear: vi.fn<ClearCursor>().mockImplementation((profileId) => {
      cursors.delete(profileId);
      return Promise.resolve();
    }),
  };
}
const SECOND_PAGE = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=page-2";
/** A two-page delta chain whose first page carries one landable PDF. */
function twoPageClient(): { client: GraphClient; requested: string[] } {
  const requested: string[] = [];
  return {
    requested,
    client: {
      request(path) {
        requested.push(path);
        if (path === "/me/drive/items/item-1/content") {
          return Promise.resolve(new Response(pdfBytes, { status: 200 }));
        }
        if (path === INITIAL_URL) {
          return Promise.resolve(
            jsonResponse({
              value: [
                {
                  id: "item-1",
                  name: "a.pdf",
                  eTag: "etag-1",
                  parentReference: { path: "/drive/root:/notes" },
                  file: { mimeType: "application/pdf" },
                },
              ],
              "@odata.nextLink": SECOND_PAGE,
            }),
          );
        }
        return Promise.resolve(jsonResponse({ value: [], "@odata.deltaLink": DELTA_LINK }));
      },
    },
  };
}

describe("runDeltaSync — adapter driver", () => {
  it("walks the delta and lands every change exactly once (staged → put+emit, deleted → emit)", async () => {
    const harness = makeHarness([
      {
        id: "item-1",
        name: "a.pdf",
        eTag: "etag-1",
        parentReference: { path: "/drive/root:/notes" },
        file: { mimeType: "application/pdf" },
      },
      {
        id: "item-2",
        name: "b.pdf",
        eTag: "etag-2",
        parentReference: { path: "/drive/root:/notes" },
        file: { mimeType: "application/pdf" },
      },
      {
        id: "item-3",
        name: "c.pdf",
        parentReference: { path: "/drive/root:/notes" },
        deleted: {},
      },
    ]);

    const result = await harness.run();

    expect(result).toEqual({
      outcome: "completed",
      landed: 2,
      deleted: 1,
      skipped: 0,
      pagesCompleted: 1,
      pagesRemaining: 0,
    });
    // two files landed → two staged emits; one deleted → one deleted emit
    expect(harness.documents).toHaveLength(3);
    expect(harness.puts).toEqual(["staging/v1/p1/notes/a.pdf", "staging/v1/p1/notes/b.pdf"]);
    // deterministic CE ids: redelivery of the same change dedupes at the event log
    expect(harness.documents.map((document) => document.id)).toEqual([
      "p1:item-1:file:etag-1",
      "p1:item-2:file:etag-2",
      "p1:item-3:deleted",
    ]);
    // delta cursor persisted under the profile that walked, after success
    expect(harness.deltaCursor.write).toHaveBeenCalled();
    const written = harness.deltaCursor.write.mock.calls[0];
    expect(written?.[0]).toBe("p1");
    expect(written?.[1]).toMatchObject({ deltaLink: DELTA_LINK });
    await expect(harness.deltaCursor.read("p1")).resolves.toMatchObject({ deltaLink: DELTA_LINK });
    expect(harness.log.error).not.toHaveBeenCalled();
    expect(harness.log.warn).not.toHaveBeenCalled();
  });

  it("walks one profile from a bell covering two and enqueues one continuation naming the other", async () => {
    const notesCursor = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=notes";
    const otherCursor = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=other";
    const requested: string[] = [];
    const client: GraphClient = {
      request(path) {
        requested.push(path);
        return Promise.resolve(jsonResponse({ value: [], "@odata.deltaLink": DELTA_LINK }));
      },
    };
    const storedCursors = new Map([
      ["notes-profile", notesCursor],
      ["other-profile", otherCursor],
    ]);
    const writtenCursors: [string, DeltaCursor][] = [];
    const deltaCursorStore: DeltaCursorStore = {
      read: (profileId) => {
        const deltaLink = storedCursors.get(profileId);
        return Promise.resolve(
          deltaLink === undefined ? null : { deltaLink, updatedAt: "2026-09-01T00:00:00.000Z" },
        );
      },
      write: (profileId, cursor) => {
        writtenCursors.push([profileId, cursor]);
        return Promise.resolve();
      },
      clear: () => Promise.resolve(),
    };
    const continuations: DeltaContinuation[] = [];

    const result = await runDeltaSync({
      client,
      store: typedStagedObjectStore(),
      eventLog: typedEventLog(),
      deltaCursorStore,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [
        { profileId: "notes-profile", rootPath: "notes" },
        { profileId: "other-profile", rootPath: "other" },
      ],
      initialUrl: INITIAL_URL,
      requestContinuation: (continuation) => {
        continuations.push(continuation);
        return Promise.resolve();
      },
    });

    expect(requested).toEqual([notesCursor]);
    expect(writtenCursors.map(([profileId]) => profileId)).toEqual(["notes-profile"]);
    expect(continuations).toEqual([
      { connection: { userId: "u1", provider: "onedrive" }, profileId: "other-profile" },
    ]);
    expect(result.pagesRemaining).toBeNull();
  });

  it("walks a single handed-over profile and enqueues no continuation", async () => {
    const otherCursor = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=other";
    const requested: string[] = [];
    const client: GraphClient = {
      request(path) {
        requested.push(path);
        return Promise.resolve(jsonResponse({ value: [], "@odata.deltaLink": DELTA_LINK }));
      },
    };
    const deltaCursorStore: DeltaCursorStore = {
      read: () =>
        Promise.resolve({ deltaLink: otherCursor, updatedAt: "2026-09-01T00:00:00.000Z" }),
      write: () => Promise.resolve(),
      clear: () => Promise.resolve(),
    };
    const continuations: DeltaContinuation[] = [];

    const result = await runDeltaSync({
      client,
      store: typedStagedObjectStore(),
      eventLog: typedEventLog(),
      deltaCursorStore,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [{ profileId: "other-profile", rootPath: "other" }],
      initialUrl: INITIAL_URL,
      requestContinuation: (continuation) => {
        continuations.push(continuation);
        return Promise.resolve();
      },
    });

    expect(requested).toEqual([otherCursor]);
    expect(continuations).toEqual([]);
    expect(result.pagesRemaining).toBe(0);
  });

  it("gives two updates to one item distinct emission ids, so both reach the event log", async () => {
    const revisedItem = (eTag: string): unknown => ({
      id: "item-1",
      name: "a.pdf",
      eTag,
      parentReference: { path: "/drive/root:/notes" },
      file: { mimeType: "application/pdf" },
    });
    const firstLink = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=first";
    const secondLink = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=second";
    const pages: { [url: string]: unknown } = {
      [INITIAL_URL]: { value: [revisedItem("etag-1")], "@odata.deltaLink": firstLink },
      [firstLink]: { value: [revisedItem("etag-2")], "@odata.deltaLink": secondLink },
    };
    const client: GraphClient = {
      request(path) {
        if (path.startsWith("/me/drive/items/")) {
          return Promise.resolve(new Response(pdfBytes, { status: 200 }));
        }
        return Promise.resolve(jsonResponse(pages[path] ?? { value: [] }));
      },
    };

    let stored: { deltaLink: string; updatedAt: string } | null = null;
    const deltaCursorStore: DeltaCursorStore = {
      read: () => Promise.resolve(stored),
      write: (_profileId, state) => {
        stored = state;
        return Promise.resolve();
      },
      clear: () => {
        stored = null;
        return Promise.resolve();
      },
    };
    const store = typedStagedObjectStore();

    // The real log dedupes source+id at write; mirror it so a colliding id
    // would silently drop the second, distinct update.
    const written: CloudEvent<unknown>[] = [];
    const seen = new Set<string>();
    const eventLog: EventLogWriter = {
      putIfAbsent(document) {
        const key = `${document.source}:${document.id}`;
        if (seen.has(key)) {
          return Promise.resolve(false);
        }
        seen.add(key);
        written.push(document);
        return Promise.resolve(true);
      },
    };

    const options = {
      client,
      store,
      eventLog,
      deltaCursorStore,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [profile],
      initialUrl: INITIAL_URL,
      requestContinuation: () => Promise.resolve(),
    };
    const firstRun = await runDeltaSync(options);
    const secondRun = await runDeltaSync(options);

    // Two delta runs over two edits of one item: each is a distinct event.
    expect(firstRun).toEqual({
      outcome: "completed",
      landed: 1,
      deleted: 0,
      skipped: 0,
      pagesCompleted: 1,
      pagesRemaining: 0,
    });
    expect(secondRun).toEqual({
      outcome: "completed",
      landed: 1,
      deleted: 0,
      skipped: 0,
      pagesCompleted: 1,
      pagesRemaining: 0,
    });
    expect(written.map((document) => document.id)).toEqual([
      "p1:item-1:file:etag-1",
      "p1:item-1:file:etag-2",
    ]);
  });

  it("falls back to the unversioned id and logs ERROR when a file change carries no eTag", async () => {
    const harness = makeHarness([
      {
        id: "item-1",
        name: "a.pdf",
        parentReference: { path: "/drive/root:/notes" },
        file: { mimeType: "application/pdf" },
      },
    ]);
    const log = createLoggerStub();

    await runDeltaSync({
      client: harness.client,
      store: harness.store,
      eventLog: harness.eventLog,
      deltaCursorStore: harness.deltaCursorStore,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [profile],
      initialUrl: INITIAL_URL,
      requestContinuation: () => Promise.resolve(),
      log,
    });

    expect(harness.documents.map((document) => document.id)).toEqual(["p1:item-1:file"]);
    // A missing eTag breaks the page contract and silences the next update, so
    // the line names the item and stays above an operator's WARN filter.
    expect(log.error).toHaveBeenCalledWith(
      "[adapter] item item-1 has no eTag; emission id p1:item-1:file is unversioned and a later update will be suppressed as a duplicate",
    );
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("records a gate-rejected lie as skipped with no S3 put and no emit", async () => {
    const harness = makeHarness([
      {
        id: "item-4",
        name: "lie.pdf",
        parentReference: { path: "/drive/root:/notes" },
        file: { mimeType: "application/pdf" },
      },
    ]);

    const result = await harness.run();

    expect(result).toEqual({
      outcome: "completed",
      landed: 0,
      deleted: 0,
      skipped: 1,
      pagesCompleted: 1,
      pagesRemaining: 0,
    });
    expect(harness.puts).toEqual([]);
    expect(harness.documents).toEqual([]);
  });

  it("skips the walk entirely when the connection has no eligible profiles", async () => {
    const harness = makeHarness([]);

    const result = await runDeltaSync({
      client: harness.client,
      store: harness.store,
      eventLog: harness.eventLog,
      deltaCursorStore: harness.deltaCursorStore,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [],
      initialUrl: INITIAL_URL,
      requestContinuation: () => Promise.resolve(),
    });

    expect(result).toEqual({
      outcome: "completed",
      landed: 0,
      deleted: 0,
      skipped: 0,
      pagesCompleted: 0,
      pagesRemaining: 0,
    });
    expect(harness.deltaCursor.read).not.toHaveBeenCalled();
  });

  it("reports failed when the walk fails and processes nothing", async () => {
    const harness = makeHarness([]);
    harness.client.request = () => Promise.resolve(new Response(null, { status: 500 }));

    const result = await harness.run();

    expect(result).toEqual({
      outcome: "failed",
      landed: 0,
      deleted: 0,
      skipped: 0,
      pagesCompleted: 0,
      pagesRemaining: null,
    });
    expect(harness.documents).toEqual([]);
    expect(harness.puts).toEqual([]);
    expect(harness.deltaCursor.write).not.toHaveBeenCalled();
  });

  it("hands the remaining profiles on even when the selected walk fails", async () => {
    const harness = makeHarness([]);
    harness.client.request = () => Promise.resolve(new Response(null, { status: 500 }));
    const continuations: DeltaContinuation[] = [];

    const result = await runDeltaSync({
      client: harness.client,
      store: harness.store,
      eventLog: harness.eventLog,
      deltaCursorStore: harness.deltaCursorStore,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [
        { profileId: "p1", rootPath: "notes" },
        { profileId: "p2", rootPath: "other" },
      ],
      initialUrl: INITIAL_URL,
      requestContinuation: (continuation) => {
        continuations.push(continuation);
        return Promise.resolve();
      },
    });

    expect(result.outcome).toBe("failed");
    expect(continuations).toEqual([
      { connection: { userId: "u1", provider: "onedrive" }, profileId: "p2" },
    ]);
  });

  it("logs a failed walk at ERROR with the page count and the cause, and never at INFO or WARN", async () => {
    const harness = makeHarness([]);
    harness.client.request = () => Promise.resolve(new Response(null, { status: 500 }));
    const log = createLoggerStub();

    await runDeltaSync({
      client: harness.client,
      store: harness.store,
      eventLog: harness.eventLog,
      deltaCursorStore: harness.deltaCursorStore,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [profile],
      initialUrl: INITIAL_URL,
      requestContinuation: () => Promise.resolve(),
      log,
    });

    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      "[adapter] delta walk failed for profile p1 after 0 page(s): reason=page-status status=500 unresolved=0",
    );
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  it("logs a deferred walk at WARN, naming the pages completed and the continuation", async () => {
    const { client } = twoPageClient();
    const log = createLoggerStub();
    const requestContinuation = vi.fn().mockResolvedValue(undefined);

    await runDeltaSync({
      client,
      store: typedStagedObjectStore({
        put: vi.fn<StagedObjectStore["put"]>().mockResolvedValue({ versionId: "v1" }),
      }),
      eventLog: typedEventLog({
        putIfAbsent: vi.fn<EventLogWriter["putIfAbsent"]>().mockResolvedValue(true),
      }),
      deltaCursorStore: makeDeltaCursorStore(),
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [profile],
      initialUrl: INITIAL_URL,
      pageBudget: 1,
      requestContinuation,
      log,
    });

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      "[adapter] delta walk deferred for profile p1: 1 page(s) completed, more remain — continuation enqueued",
    );
    expect(requestContinuation).toHaveBeenCalledWith({
      connection: { userId: "u1", provider: "onedrive" },
      profileId: "p1",
      resumeLink: SECOND_PAGE,
    });
    // A healthy deferred walk is not a failure, so it emits no ERROR or INFO line.
    expect(log.info).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it("a duplicate emit (putIfAbsent false) is counted as skipped — never as landed or deleted", async () => {
    const harness = makeHarness([
      {
        id: "item-1",
        name: "a.pdf",
        parentReference: { path: "/drive/root:/notes" },
        file: { mimeType: "application/pdf" },
      },
      {
        id: "item-3",
        name: "c.pdf",
        parentReference: { path: "/drive/root:/notes" },
        deleted: {},
      },
    ]);
    harness.putIfAbsent.mockResolvedValue(false);

    const result = await harness.run();

    expect(result).toEqual({
      outcome: "completed",
      landed: 0,
      deleted: 0,
      skipped: 2,
      pagesCompleted: 1,
      pagesRemaining: 0,
    });
  });
  it("a walk that spends its page budget lands what it fetched, leaves the cursor untouched and re-enqueues a continuation carrying the resume link", async () => {
    const { client, requested } = twoPageClient();
    const deltaCursor = makeDeltaCursorStore();
    const continuations: DeltaContinuation[] = [];
    const result = await runDeltaSync({
      client,
      store: typedStagedObjectStore(),
      eventLog: typedEventLog(),
      deltaCursorStore: deltaCursor,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [profile],
      initialUrl: INITIAL_URL,
      pageBudget: 1,
      requestContinuation: (continuation) => {
        continuations.push(continuation);
        return Promise.resolve();
      },
    });
    // Landed the page it bought, and says plainly that pages remain: graph
    // reports no total, so the count is unknown rather than zero.
    expect(result).toEqual({
      outcome: "completed",
      landed: 1,
      deleted: 0,
      skipped: 0,
      pagesCompleted: 1,
      pagesRemaining: null,
    });
    expect(requested).not.toContain(SECOND_PAGE);
    // A first walk has no terminal cursor yet, and a deferred walk leaves the
    // row untouched: the bell carries the resume link instead.
    expect(deltaCursor.write).not.toHaveBeenCalled();
    expect(await deltaCursor.read("p1")).toBeNull();
    expect(continuations).toEqual([
      {
        connection: { userId: "u1", provider: "onedrive" },
        profileId: "p1",
        resumeLink: SECOND_PAGE,
      },
    ]);
  });

  it("resumes a continuation from the bell's resumeLink, keeps the old terminal cursor, and re-enqueues its own link when it defers again", async () => {
    const oldCursor = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=old-terminal";
    const nextAfterResume = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=page-3";
    const requested: string[] = [];
    const client: GraphClient = {
      request(path) {
        requested.push(path);
        return Promise.resolve(jsonResponse({ value: [], "@odata.nextLink": nextAfterResume }));
      },
    };
    const deltaCursor = makeDeltaCursorStore({
      p1: { deltaLink: oldCursor, updatedAt: "2026-09-01T00:00:00.000Z" },
    });
    const continuations: DeltaContinuation[] = [];

    const result = await runDeltaSync({
      client,
      store: typedStagedObjectStore(),
      eventLog: typedEventLog(),
      deltaCursorStore: deltaCursor,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [profile],
      initialUrl: INITIAL_URL,
      resumeLink: SECOND_PAGE,
      pageBudget: 1,
      requestContinuation: (continuation) => {
        continuations.push(continuation);
        return Promise.resolve();
      },
    });

    expect(requested).toEqual([SECOND_PAGE]);
    expect(deltaCursor.write).not.toHaveBeenCalled();
    expect((await deltaCursor.read("p1"))?.deltaLink).toBe(oldCursor);
    expect(continuations).toEqual([
      {
        connection: { userId: "u1", provider: "onedrive" },
        profileId: "p1",
        resumeLink: nextAfterResume,
      },
    ]);
    expect(result.pagesCompleted).toBe(1);
    expect(result.pagesRemaining).toBeNull();
  });
  it("writes no object, event-log row or cursor for a profile deleted while the walk runs", async () => {
    let live = true;
    const continuations: DeltaContinuation[] = [];
    const client: GraphClient = {
      request(path) {
        if (path === "/me/drive/items/item-1/content") {
          live = false;
          return Promise.resolve(new Response(pdfBytes, { status: 200 }));
        }
        return Promise.resolve(
          jsonResponse({
            value: [
              {
                id: "item-1",
                name: "a.pdf",
                eTag: "etag-1",
                parentReference: { path: "/drive/root:/notes" },
                file: { mimeType: "application/pdf" },
              },
              {
                id: "item-2",
                deleted: {},
                parentReference: { path: "/drive/root:/notes" },
              },
            ],
            "@odata.deltaLink": DELTA_LINK,
          }),
        );
      },
    };
    const put = vi.fn<StagedObjectStore["put"]>().mockResolvedValue({ versionId: "v1" });
    const putIfAbsent = vi.fn<EventLogWriter["putIfAbsent"]>().mockResolvedValue(true);
    const cursorWrites: [string, DeltaCursor][] = [];
    const deltaCursorStore: DeltaCursorStore = {
      read: () => Promise.resolve(null),
      write: (profileId, cursor, guard) => {
        // Simulate the guarded DynamoDB write rejecting once the row is deleted.
        if (guard !== undefined && !live) return Promise.resolve();
        cursorWrites.push([profileId, cursor]);
        return Promise.resolve();
      },
      clear: () => Promise.resolve(),
    };

    const result = await runDeltaSync({
      client,
      store: typedStagedObjectStore({ put }),
      eventLog: typedEventLog({ putIfAbsent }),
      deltaCursorStore,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [
        {
          profileId: "p1",
          rootPath: "notes",
          guard: { tableName: "sync-profiles", userId: "u1", profileId: "p1" },
        },
      ],
      isProfileLive: () => Promise.resolve(live),
      initialUrl: INITIAL_URL,
      requestContinuation: (continuation) => {
        continuations.push(continuation);
        return Promise.resolve();
      },
    });

    expect(result).toMatchObject({
      outcome: "completed",
      landed: 0,
      deleted: 0,
      skipped: 2,
      pagesCompleted: 1,
      pagesRemaining: 0,
    });
    expect(put).not.toHaveBeenCalled();
    expect(putIfAbsent).not.toHaveBeenCalled();
    expect(cursorWrites).toEqual([]);
    expect(continuations).toEqual([]);
  });

  it("enqueues no continuation bell when the profile is deleted while its last budgeted page is handled", async () => {
    const guard = { tableName: "sync-profiles", userId: "u1", profileId: "p1" };
    let live = true;
    const { client: twoPage } = twoPageClient();
    const client: GraphClient = {
      request(path) {
        if (path === "/me/drive/items/item-1/content") {
          live = false;
          return Promise.resolve(new Response(pdfBytes, { status: 200 }));
        }
        return twoPage.request(path);
      },
    };
    const deltaCursor = makeDeltaCursorStore();
    const continuations: DeltaContinuation[] = [];
    const log = createLoggerStub();

    const result = await runDeltaSync({
      client,
      store: typedStagedObjectStore(),
      eventLog: typedEventLog(),
      deltaCursorStore: deltaCursor,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [{ ...profile, guard }],
      isProfileLive: () => Promise.resolve(live),
      initialUrl: INITIAL_URL,
      pageBudget: 1,
      requestContinuation: (continuation) => {
        continuations.push(continuation);
        return Promise.resolve();
      },
      log,
    });

    expect(result).toMatchObject({
      outcome: "completed",
      landed: 0,
      deleted: 0,
      skipped: 1,
      pagesCompleted: 1,
      pagesRemaining: 0,
    });
    expect(continuations).toEqual([]);
    expect(deltaCursor.write).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith("[adapter] delta walk stopped for deleted profile p1");
  });

  it("enqueues no continuation bell when the profile is deleted after the walk's last page check, before the continuation send", async () => {
    const guard = { tableName: "sync-profiles", userId: "u1", profileId: "p1" };
    const requested: string[] = [];
    const client: GraphClient = {
      request(path) {
        requested.push(path);
        return Promise.resolve(jsonResponse({ value: [], "@odata.nextLink": SECOND_PAGE }));
      },
    };
    let checks = 0;
    const continuations: DeltaContinuation[] = [];
    const log = createLoggerStub();

    const result = await runDeltaSync({
      client,
      store: typedStagedObjectStore(),
      eventLog: typedEventLog(),
      deltaCursorStore: makeDeltaCursorStore(),
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [{ ...profile, guard }],
      isProfileLive: () => {
        checks += 1;
        // The walk checks before requesting the page and after handling it; the
        // third check is the adapter's re-check immediately before the send.
        return Promise.resolve(checks <= 2);
      },
      initialUrl: INITIAL_URL,
      pageBudget: 1,
      requestContinuation: (continuation) => {
        continuations.push(continuation);
        return Promise.resolve();
      },
      log,
    });

    expect(requested).toEqual([INITIAL_URL]);
    expect(continuations).toEqual([]);
    expect(result).toMatchObject({
      outcome: "completed",
      pagesCompleted: 1,
      pagesRemaining: 0,
    });
    expect(log.info).toHaveBeenCalledWith("[adapter] delta walk stopped for deleted profile p1");
  });

  it("does not fan out a continuation bell for a remaining profile already deleted", async () => {
    const liveGuard = { tableName: "sync-profiles", userId: "u1", profileId: "p1" };
    const deletedGuard = { tableName: "sync-profiles", userId: "u1", profileId: "p2" };
    const requested: string[] = [];
    const client: GraphClient = {
      request(path) {
        requested.push(path);
        return Promise.resolve(jsonResponse({ value: [], "@odata.deltaLink": DELTA_LINK }));
      },
    };
    const deltaCursor = makeDeltaCursorStore();
    const continuations: DeltaContinuation[] = [];
    const log = createLoggerStub();

    const result = await runDeltaSync({
      client,
      store: typedStagedObjectStore(),
      eventLog: typedEventLog(),
      deltaCursorStore: deltaCursor,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [
        { profileId: "p1", rootPath: "notes", guard: liveGuard },
        { profileId: "p2", rootPath: "other", guard: deletedGuard },
      ],
      isProfileLive: (guard) => Promise.resolve(guard.profileId !== "p2"),
      initialUrl: INITIAL_URL,
      requestContinuation: (continuation) => {
        continuations.push(continuation);
        return Promise.resolve();
      },
      log,
    });

    expect(continuations).toEqual([]);
    expect(requested).toEqual([INITIAL_URL]);
    expect(deltaCursor.write).toHaveBeenCalledWith(
      "p1",
      expect.objectContaining({ deltaLink: DELTA_LINK }),
      liveGuard,
    );
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith("[adapter] skipped continuation for deleted profile p2");
    expect(result.outcome).toBe("completed");
  });

  it("stops a resumed continuation without fetching or enqueuing another bell when the profile is deleted", async () => {
    const guard = { tableName: "sync-profiles", userId: "u1", profileId: "p1" };
    const requested: string[] = [];
    const client: GraphClient = {
      request(path) {
        requested.push(path);
        return Promise.resolve(jsonResponse({ value: [], "@odata.deltaLink": DELTA_LINK }));
      },
    };
    const deltaCursor = makeDeltaCursorStore();
    const continuations: DeltaContinuation[] = [];

    const result = await runDeltaSync({
      client,
      store: typedStagedObjectStore(),
      eventLog: typedEventLog(),
      deltaCursorStore: deltaCursor,
      connection: { userId: "u1", provider: "onedrive" },
      profiles: [{ ...profile, guard }],
      isProfileLive: () => Promise.resolve(false),
      initialUrl: INITIAL_URL,
      resumeLink: SECOND_PAGE,
      requestContinuation: (continuation) => {
        continuations.push(continuation);
        return Promise.resolve();
      },
    });

    expect(requested).toEqual([]);
    expect(continuations).toEqual([]);
    expect(deltaCursor.write).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      outcome: "completed",
      pagesCompleted: 0,
      pagesRemaining: 0,
    });
  });

  it("leaves the token and the continuation alone when landing fails, so the retry re-walks the same pages", async () => {
    const { client } = twoPageClient();
    const deltaCursor = makeDeltaCursorStore();
    const continuations: DeltaContinuation[] = [];
    await expect(
      runDeltaSync({
        client,
        store: typedStagedObjectStore({
          put: () => Promise.reject(new Error("s3 unavailable")),
        }),
        eventLog: typedEventLog(),
        deltaCursorStore: deltaCursor,
        connection: { userId: "u1", provider: "onedrive" },
        profiles: [profile],
        initialUrl: INITIAL_URL,
        pageBudget: 1,
        requestContinuation: (continuation) => {
          continuations.push(continuation);
          return Promise.resolve();
        },
      }),
    ).rejects.toThrow("s3 unavailable");
    // Advancing the token past unlanded changes would lose them for good.
    expect(deltaCursor.write).not.toHaveBeenCalled();
    expect(continuations).toEqual([]);
  });
});
