import { describe, expect, it } from "vitest";
import {
  normalizeRelativePath,
  walkDelta,
  type DeltaWalkOptions,
  type DeltaWalkProfile,
  type DeltaWalkResult,
  type FileChangeEvent,
} from "./delta-walk.js";
import type { DeltaCursor, DeltaCursorStore } from "./delta-cursor-store.js";
import type { GraphClient } from "../tokens/graph-client.js";

/**
 * The walk hands each page to `handlePage` and keeps nothing, which these tests
 * observe by collecting the pages it handled. The page boundary itself is
 * pinned by the hand-off test below.
 */
async function walk(
  options: Omit<DeltaWalkOptions, "handlePage">,
): Promise<DeltaWalkResult & { events: FileChangeEvent[] }> {
  const events: FileChangeEvent[] = [];
  const result = await walkDelta({
    ...options,
    handlePage: (handed) => {
      events.push(...handed);
      return Promise.resolve();
    },
  });
  return { ...result, events };
}

const INITIAL_URL =
  "https://graph.microsoft.com/v1.0/me/drive/root/delta?$select=id,name,eTag,parentReference,file,folder,deleted";

function makeCursor(overrides: Partial<DeltaCursor> = {}): DeltaCursor {
  return {
    deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=opaque-abc",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeProfile(overrides: Partial<DeltaWalkProfile> = {}): DeltaWalkProfile {
  return { profileId: "p1", rootPath: "notes", ...overrides };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function memCursorStore(initial: DeltaCursor | null = null): DeltaCursorStore & {
  current: DeltaCursor | null;
  writes: number;
  clears: number;
  reads: string[];
} {
  const store = {
    current: initial,
    writes: 0,
    clears: 0,
    reads: [] as string[],
    async read(profileId: string) {
      store.reads.push(profileId);
      return Promise.resolve(store.current);
    },
    write(_profileId: string, next: DeltaCursor) {
      store.writes += 1;
      store.current = next;
      return Promise.resolve();
    },
    clear() {
      store.clears += 1;
      store.current = null;
      return Promise.resolve();
    },
  };
  return store;
}

function scriptedClient(responses: (() => Response)[]): {
  client: GraphClient;
  paths: string[];
} {
  const paths: string[] = [];
  const client: GraphClient = {
    request(path) {
      paths.push(path);
      const next = responses.shift();
      if (next === undefined) {
        return Promise.resolve(jsonResponse({ value: [] }));
      }
      return Promise.resolve(next());
    },
  };
  return { client, paths };
}

function page(items: unknown[], links?: { nextLink?: string; deltaLink?: string }): Response {
  const body: { [key: string]: unknown } = { value: items };
  if (links?.nextLink !== undefined) {
    body["@odata.nextLink"] = links.nextLink;
  }
  if (links?.deltaLink !== undefined) {
    body["@odata.deltaLink"] = links.deltaLink;
  }
  return jsonResponse(body);
}
const TERMINAL_LINK = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=done";
const nextLinkFor = (pageNumber: number): string =>
  `https://graph.microsoft.com/v1.0/me/drive/root/delta?token=page-${pageNumber}`;
/**
 * A scripted delta chain of `pages` pages of 200 files: the shape a full
 * enumerate of a real drive arrives in. Every page but the last carries a
 * nextLink, the last carries the terminal deltaLink.
 */
function driveChain(pages: number): { client: GraphClient; paths: string[] } {
  const responses: (() => Response)[] = [];
  for (let pageIndex = 0; pageIndex < pages; pageIndex += 1) {
    const items = Array.from({ length: 200 }, (_, offset) =>
      fileItem({ id: `i${pageIndex * 200 + offset}`, name: `f${pageIndex * 200 + offset}.pdf` }),
    );
    const isLast = pageIndex === pages - 1;
    responses.push(() =>
      page(items, isLast ? { deltaLink: TERMINAL_LINK } : { nextLink: nextLinkFor(pageIndex + 1) }),
    );
  }
  return scriptedClient(responses);
}

// Shapes captured from a real personal-drive delta (probe, 2026-09-25): items
// inside the drive carry driveType/driveId/id/path/siteId; the drive root is a
// folder whose parentReference carries only driveType/driveId.
const DRIVE_ID = "3ED2640302C59E0B";
const DRIVE_ROOT_ID = `${DRIVE_ID}!sea8cc6beffdb43d7976fbc7da445c639`;
const SITE_ID = "37d29b46-6d27-45d9-b8d5-5b1f72b36cfc";

/** A real delta `parentReference` for an item inside the drive. */
function parentRef(path: string): { [key: string]: unknown } {
  return { driveType: "personal", driveId: DRIVE_ID, id: DRIVE_ROOT_ID, path, siteId: SITE_ID };
}

/** The drive-root item: a folder whose parentReference has no `path`. */
const driveRootItem = {
  id: DRIVE_ROOT_ID,
  name: "root",
  folder: { childCount: 2 },
  parentReference: { driveType: "personal", driveId: DRIVE_ID },
};

const fileItem = (overrides: { [key: string]: unknown }): { [key: string]: unknown } => ({
  id: "item-1",
  name: "a.pdf",
  parentReference: parentRef("/drive/root:/notes"),
  file: { mimeType: "application/pdf" },
  ...overrides,
});

describe("normalizeRelativePath", () => {
  it.each([
    ["/drive/root:", ""],
    ["/drive/root:/", ""],
    ["/drive/root:/notes", "notes"],
    [undefined, undefined],
    ["not-a-drive-root-path", undefined],
  ])("normalizeRelativePath(%o) -> %o", (input, expected) => {
    expect(normalizeRelativePath(input)).toBe(expected);
  });
});

describe("walkDelta", () => {
  it("full enumeration on first run: pages the nextLink chain and classifies created files", async () => {
    const store = memCursorStore(null);
    const { client, paths } = scriptedClient([
      () =>
        page([fileItem({ id: "i1", name: "a.pdf" })], {
          nextLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=p1",
        }),
      () =>
        page([fileItem({ id: "i2", name: "b.pdf" })], {
          deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=final",
        }),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ profileId: "p1", rootPath: "notes" }),
      initialUrl: INITIAL_URL,
      // This test pages a whole chain; the budget is a separate behaviour.
      pageBudget: 10,
    });

    expect(paths).toEqual([
      INITIAL_URL,
      "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=p1",
    ]);
    expect(result.outcome).toBe("continued");
    expect(result.pagesCompleted).toBe(2);
    expect(result.resumeLink).toBeUndefined();
    expect(result.deltaLink).toBe(
      "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=final",
    );
    expect(result.events).toMatchObject([
      {
        kind: "file",
        profileId: "p1",
        itemId: "i1",
        name: "a.pdf",
        relativePath: "notes",
        mimeType: "application/pdf",
      },
      {
        kind: "file",
        profileId: "p1",
        itemId: "i2",
        name: "b.pdf",
        relativePath: "notes",
        mimeType: "application/pdf",
      },
    ]);
  });

  it("incremental walk uses the stored deltaLink URL verbatim — never re-appends query params", async () => {
    const state = makeCursor({
      deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=opaque-abc",
    });
    const store = memCursorStore(state);
    const { client, paths } = scriptedClient([() => page([], { deltaLink: state.deltaLink })]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });

    expect(paths).toEqual([state.deltaLink]);
    expect(result.outcome).toBe("continued");
  });

  it("reads the cursor of the profile it walks, so two profiles never share a read position", async () => {
    const store = memCursorStore(makeCursor());
    const { client } = scriptedClient([() => page([], { deltaLink: TERMINAL_LINK })]);

    await walk({
      client,
      store,
      profile: makeProfile({ profileId: "p2" }),
      initialUrl: INITIAL_URL,
    });

    expect(store.reads).toEqual(["p2"]);
  });

  it("drains to the terminal deltaLink and persists it only on successful completion", async () => {
    const store = memCursorStore(null);
    const { client } = scriptedClient([
      () =>
        page([fileItem({ id: "i1", name: "a.pdf" })], {
          nextLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=p1",
        }),
      () =>
        page([], { deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=done" }),
    ]);

    await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
      pageBudget: 10,
    });

    expect(store.writes).toBe(1);
    expect(store.current?.deltaLink).toBe(
      "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=done",
    );
  });

  it("fails when a page carries neither deltaLink nor nextLink — reporting success would leave the token unadvanced", async () => {
    const state = makeCursor({
      deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=opaque-abc",
    });
    const store = memCursorStore(state);
    const { client } = scriptedClient([() => page([])]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("failed");
    expect(store.writes).toBe(0);
    expect(store.current?.deltaLink).toBe(state.deltaLink);
  });

  it("mid-run failure persists nothing — the last complete token stays authoritative", async () => {
    const state = makeCursor({
      deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=opaque-abc",
    });
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page([fileItem({ id: "i1", name: "a.pdf" })], {
          nextLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=p1",
        }),
      () => jsonResponse({ error: { code: "serviceUnavailable" } }, 503),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
      pageBudget: 10,
    });

    expect(result.outcome).toBe("failed");
    expect(store.writes).toBe(0);
    expect(store.current?.deltaLink).toBe(state.deltaLink);
  });

  it("maps deleted:{} file facets to deleted events with the normalized path", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page(
          [
            {
              id: "gone-1",
              deleted: {},
              name: "a.pdf",
              parentReference: parentRef("/drive/root:/notes"),
            },
          ],
          { deltaLink: state.deltaLink },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ profileId: "p1", rootPath: "notes" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("continued");
    expect(result.events).toMatchObject([
      {
        kind: "deleted",
        profileId: "p1",
        itemId: "gone-1",
        name: "a.pdf",
        relativePath: "notes",
        isFolder: false,
      },
    ]);
  });

  it("a deleted folder carrying both folder and deleted facets classifies as deleted, not folder", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page(
          [
            {
              id: "folder-1",
              deleted: {},
              folder: {},
              name: "sub",
              parentReference: parentRef("/drive/root:/notes"),
            },
          ],
          { deltaLink: state.deltaLink },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ profileId: "p1", rootPath: "notes" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.events).toMatchObject([
      {
        kind: "deleted",
        profileId: "p1",
        itemId: "folder-1",
        name: "sub",
        relativePath: "notes",
        isFolder: true,
      },
    ]);
  });

  it("does not substitute the item id for a deleted item whose name is omitted", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page([{ id: "gone-1", deleted: {}, parentReference: parentRef("/drive/root:/notes") }], {
          deltaLink: state.deltaLink,
        }),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ profileId: "p1", rootPath: "notes" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.events).toMatchObject([
      { kind: "deleted", profileId: "p1", itemId: "gone-1", relativePath: "notes" },
    ]);
    expect(result.events[0]?.name).toBeUndefined();
  });

  // Production shape (2026-11-06): Graph strips the name and the parent path on
  // delete, so a deleted item arrives with only its own id and the parent id.
  it("emits a path-less deleted file as itemId only instead of failing the walk", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page(
          [
            {
              id: "gone-file",
              deleted: { state: "deleted" },
              file: { mimeType: "application/pdf" },
              parentReference: { driveType: "personal", driveId: DRIVE_ID, id: DRIVE_ROOT_ID },
            },
          ],
          { deltaLink: state.deltaLink },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ profileId: "p1", rootPath: "notes" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("continued");
    expect(result.unresolvedPathCount).toBe(0);
    expect(result.events).toEqual([
      { kind: "deleted", profileId: "p1", itemId: "gone-file", isFolder: false },
    ]);
    expect(store.writes).toBe(1);
  });

  it("completes the walk when a path-less deleted folder carries both folder and deleted facets", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page(
          [
            {
              id: "gone-folder",
              deleted: { state: "deleted" },
              folder: { childCount: 2 },
              parentReference: { driveType: "personal", driveId: DRIVE_ID, id: DRIVE_ROOT_ID },
            },
          ],
          { deltaLink: state.deltaLink },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ profileId: "p1", rootPath: "notes" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("continued");
    expect(result.events).toEqual([
      { kind: "deleted", profileId: "p1", itemId: "gone-folder", isFolder: true },
    ]);
    expect(store.writes).toBe(1);
  });

  it("attributes a path-less deletion to the profile that is walking, because it is the walk that covers the drive", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page(
          [
            {
              id: "gone-file",
              deleted: { state: "deleted" },
              file: { mimeType: "application/pdf" },
              parentReference: { driveType: "personal", driveId: DRIVE_ID, id: DRIVE_ROOT_ID },
            },
          ],
          { deltaLink: state.deltaLink },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ profileId: "p1", rootPath: "notes" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("continued");
    expect(result.events.map((event) => [event.profileId, event.itemId])).toEqual([
      ["p1", "gone-file"],
    ]);
  });

  it("410 Gone resets: clears the stored token, re-enumerates from scratch, outcome reset", async () => {
    const state = makeCursor({
      deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=opaque-abc",
    });
    const store = memCursorStore(state);
    const { client, paths } = scriptedClient([
      () => jsonResponse({ error: { code: "itemNotFound" } }, 410),
      () =>
        page([fileItem({ id: "i1", name: "a.pdf" })], {
          deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=fresh",
        }),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("reset");
    expect(result.events.length).toBe(1);
    expect(store.clears).toBe(1);
    expect(paths).toEqual([state.deltaLink, INITIAL_URL]);
    expect(store.current?.deltaLink).toBe(
      "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=fresh",
    );
  });

  it("syncStateNotFound (40x) resets the same way, but other 5xx surfaces failed", async () => {
    const syncStore = memCursorStore(makeCursor());
    const { client: syncClient } = scriptedClient([
      () => jsonResponse({ error: { code: "syncStateNotFound" } }, 400),
      () =>
        page([], { deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=fresh" }),
    ]);
    const syncResult = await walk({
      client: syncClient,
      store: syncStore,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });
    expect(syncResult.outcome).toBe("reset");
    expect(syncStore.clears).toBe(1);

    const errStore = memCursorStore(makeCursor());
    const { client: errClient } = scriptedClient([
      () => jsonResponse({ error: { code: "serviceUnavailable" } }, 503),
    ]);
    const errResult = await walk({
      client: errClient,
      store: errStore,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });
    expect(errResult.outcome).toBe("failed");
    expect(errStore.clears).toBe(0);
  });

  it("surfaces the reset to the caller with didReset on the result", async () => {
    const store = memCursorStore(makeCursor());
    const { client } = scriptedClient([
      () => jsonResponse({ error: { code: "itemNotFound" } }, 410),
      () =>
        page([], { deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=fresh" }),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("reset");
    expect(result.didReset).toBe(true);
  });

  it("a reset that immediately resets again returns failed — the reset rule is applied once", async () => {
    const state = makeCursor({
      deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=opaque-abc",
    });
    const store = memCursorStore(state);
    const { client, paths } = scriptedClient([
      () => jsonResponse({ error: { code: "itemNotFound" } }, 410),
      () => jsonResponse({ error: { code: "syncStateNotFound" } }, 410),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("failed");
    expect(store.clears).toBe(1);
    expect(store.writes).toBe(0);
    expect(paths).toEqual([state.deltaLink, INITIAL_URL]);
  });

  it("a reset on a continuation page clears the token and re-enumerates from initialUrl, keeping pre-reset events", async () => {
    const state = makeCursor({
      deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=opaque-abc",
    });
    const store = memCursorStore(state);
    const { client, paths } = scriptedClient([
      () =>
        page([fileItem({ id: "before", name: "before.pdf" })], {
          nextLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=p1",
        }),
      () => jsonResponse({ error: { code: "syncStateNotFound" } }, 410),
      () =>
        page([fileItem({ id: "after", name: "after.pdf" })], {
          deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=fresh",
        }),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
      pageBudget: 10,
    });

    expect(result.outcome).toBe("reset");
    expect(result.didReset).toBe(true);
    expect(store.clears).toBe(1);
    expect(paths).toEqual([
      state.deltaLink,
      "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=p1",
      INITIAL_URL,
    ]);
    expect(store.current?.deltaLink).toBe(
      "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=fresh",
    );
    expect(result.events.map((event) => event.itemId)).toEqual(["before", "after"]);
  });

  it("normalizes OneDrive parentReference paths — the format never leaks past the walk", async () => {
    const store = memCursorStore(null);
    const { client } = scriptedClient([
      () =>
        page(
          [
            fileItem({
              id: "i1",
              name: "a.pdf",
              parentReference: parentRef("/drive/root:/notes/sub/deep"),
            }),
          ],
          { deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=final" },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ rootPath: "notes" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.events[0]).toMatchObject({ relativePath: "notes/sub/deep" });
  });

  it("filters items outside the profile root path, so one walk lands only its own profile's items", async () => {
    const store = memCursorStore(null);
    const { client } = scriptedClient([
      () =>
        page(
          [
            fileItem({
              id: "inside",
              name: "a.pdf",
              parentReference: parentRef("/drive/root:/notes"),
            }),
            fileItem({
              id: "outside",
              name: "x.pdf",
              parentReference: parentRef("/drive/root:/other"),
            }),
          ],
          { deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=final" },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ profileId: "p1", rootPath: "notes" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.events.map((event) => [event.profileId, event.itemId])).toEqual([
      ["p1", "inside"],
    ]);
  });

  it("tolerates a parentReference without path: the page parses and the unresolved item is surfaced, not dropped", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page(
          [
            {
              id: "no-path-1",
              name: "a.pdf",
              parentReference: { driveType: "personal", driveId: DRIVE_ID },
              file: { mimeType: "application/pdf" },
            },
          ],
          { deltaLink: state.deltaLink },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });

    expect(result.unresolvedPathCount).toBe(1);
    expect(result.events).toHaveLength(0);
    expect(result.outcome).toBe("failed");
    expect(store.writes).toBe(0);
    expect(result.failure).toMatchObject({
      reason: "unresolved-items",
      unresolvedItemIds: ["no-path-1"],
    });
  });

  it("tolerates an absent parentReference: the page parses and the unresolved item is surfaced, not dropped", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page([{ id: "no-parent-1", name: "a.pdf", file: { mimeType: "application/pdf" } }], {
          deltaLink: state.deltaLink,
        }),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });

    expect(result.unresolvedPathCount).toBe(1);
    expect(result.events).toHaveLength(0);
    expect(result.outcome).toBe("failed");
    expect(store.writes).toBe(0);
    expect(result.failure).toMatchObject({
      reason: "unresolved-items",
      unresolvedItemIds: ["no-parent-1"],
    });
  });

  it("reports the page status and Graph error code when a page fails, so the cause needs no second probe", async () => {
    const store = memCursorStore(makeCursor());
    const { client } = scriptedClient([
      () => jsonResponse({ error: { code: "generalException", message: "boom" } }, 500),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("failed");
    expect(result.failure).toMatchObject({
      reason: "page-status",
      status: 500,
      errorCode: "generalException",
      unresolvedItemIds: [],
    });
  });

  it("routes changes to a '/'-rooted profile instead of silently dropping every item", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page(
          [fileItem({ id: "i1", name: "a.pdf", parentReference: parentRef("/drive/root:/notes") })],
          { deltaLink: state.deltaLink },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ profileId: "root", rootPath: "/" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("continued");
    expect(result.events).toMatchObject([
      { profileId: "root", itemId: "i1", relativePath: "notes" },
    ]);
  });

  it("routes changes to a profile whose root path carries a leading slash instead of silently dropping every item", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page(
          [
            fileItem({
              id: "i1",
              name: "a.pdf",
              parentReference: parentRef("/drive/root:/onyx/NoteAir5C/Notebooks"),
            }),
          ],
          { deltaLink: state.deltaLink },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ rootPath: "/onyx/NoteAir5C/Notebooks" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("continued");
    expect(result.events).toMatchObject([
      { itemId: "i1", relativePath: "onyx/NoteAir5C/Notebooks" },
    ]);
  });

  it("treats an empty root path as the whole drive", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page(
          [
            fileItem({
              id: "i1",
              name: "a.pdf",
              parentReference: parentRef("/drive/root:/anywhere"),
            }),
          ],
          { deltaLink: state.deltaLink },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ rootPath: "" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.events).toMatchObject([{ itemId: "i1", relativePath: "anywhere" }]);
  });

  it("matches a nested root path by prefix and drops a sibling path", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page(
          [
            fileItem({
              id: "inside",
              name: "a.pdf",
              parentReference: parentRef("/drive/root:/notes/sub/deep"),
            }),
            fileItem({
              id: "sibling",
              name: "b.pdf",
              parentReference: parentRef("/drive/root:/notes/subway"),
            }),
          ],
          { deltaLink: state.deltaLink },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ rootPath: "notes/sub" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.events).toMatchObject([{ itemId: "inside", relativePath: "notes/sub/deep" }]);
  });

  it("counts a drive-root item rather than emitting an empty relativePath or failing the walk", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page(
          [fileItem({ id: "root-1", name: "a.pdf", parentReference: parentRef("/drive/root:") })],
          { deltaLink: state.deltaLink },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ profileId: "root", rootPath: "/" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("continued");
    expect(result.events).toHaveLength(0);
    expect(result.driveRootItemCount).toBe(1);
    expect(store.writes).toBe(1);
  });

  it("ignores the path-less drive-root folder instead of failing the walk", async () => {
    const state = makeCursor();
    const store = memCursorStore(state);
    const { client } = scriptedClient([
      () =>
        page([driveRootItem, fileItem({ id: "i1", name: "a.pdf" })], {
          deltaLink: state.deltaLink,
        }),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ rootPath: "notes" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("continued");
    expect(result.unresolvedPathCount).toBe(0);
    expect(result.events).toMatchObject([{ kind: "file", itemId: "i1", relativePath: "notes" }]);
    expect(store.writes).toBe(1);
  });

  it("does not emit created/updated events for folder items (gate is file-only)", async () => {
    const store = memCursorStore(null);
    const { client } = scriptedClient([
      () =>
        page(
          [
            {
              id: "folder-1",
              folder: {},
              name: "sub",
              parentReference: parentRef("/drive/root:/notes"),
            },
          ],
          { deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=final" },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });

    expect(result.events).toHaveLength(0);
  });

  it("classifies a file item with no mimeType instead of rejecting the whole page", async () => {
    const store = memCursorStore(null);
    const { client } = scriptedClient([
      () =>
        page([fileItem({ id: "i1", name: "a.unknown", file: {} })], {
          deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=final",
        }),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({ rootPath: "notes" }),
      initialUrl: INITIAL_URL,
    });

    expect(result.outcome).toBe("continued");
    expect(result.events).toMatchObject([
      { kind: "file", itemId: "i1", name: "a.unknown", relativePath: "notes" },
    ]);
    expect(result.events[0]).not.toHaveProperty("mimeType");
  });

  it("carries the top-level driveItem eTag through as the version dimension", async () => {
    const store = memCursorStore(null);
    const { client } = scriptedClient([
      () =>
        page([fileItem({ id: "i1", name: "a.pdf", eTag: "etag-1" })], {
          deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=final",
        }),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });

    expect(result.events[0]).toMatchObject({ kind: "file", eTag: "etag-1" });
  });

  it("stops at the page budget mid-chain and returns the resume link instead of walking on", async () => {
    const store = memCursorStore(null);
    const secondPage = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=page-2";
    const { client, paths } = scriptedClient([
      () => page([fileItem({ id: "i1", name: "a.pdf" })], { nextLink: secondPage }),
      () =>
        page([fileItem({ id: "i2", name: "b.pdf" })], {
          deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=final",
        }),
    ]);
    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
      pageBudget: 1,
    });
    // The budget is spent on the first page, so the second is never requested.
    expect(paths).toEqual([INITIAL_URL]);
    expect(result.outcome).toBe("deferred");
    expect(result.pagesCompleted).toBe(1);
    expect(result.resumeLink).toBe(secondPage);
    expect(result.deltaLink).toBeUndefined();
    // Events already fetched are returned; dropping them would lose changes the
    // resume cursor is about to skip over.
    expect(result.events.map((event) => event.itemId)).toEqual(["i1"]);
    // The walker never advances the token past unlanded changes, so it writes nothing.
    expect(store.writes).toBe(0);
  });
  it("walks a production-sized drive of 1000 items over 5 pages in one invocation, with no continuation", async () => {
    const store = memCursorStore(null);
    // Five pages of 200 is the whole production drive: one bell, not a chain.
    const { client, paths } = driveChain(5);
    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });
    // Both budgets are the defaults here, so this is the whole catch-up:
    // every page is fetched and handled, and the walk hands back no resume link.
    expect(paths).toHaveLength(5);
    expect(result.events).toHaveLength(1000);
    expect(result.outcome).toBe("continued");
    expect(result.pagesCompleted).toBe(5);
    expect(result.resumeLink).toBeUndefined();
    expect(result.deltaLink).toBe(TERMINAL_LINK);
  });
  it("stops at the first page boundary past its time budget and returns the link it stopped on", async () => {
    const store = memCursorStore(null);
    const { client, paths } = driveChain(10);
    // A page costs 24-29 s in production and the budget is 180 s, so the eighth
    // page is the first that lands the walk past it.
    let elapsedMs = 0;
    const now = (): number => {
      const at = elapsedMs;
      elapsedMs += 25_000;
      return at;
    };
    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
      pageBudget: 10,
      timeBudgetMs: 180_000,
      now,
    });
    expect(paths).toHaveLength(8);
    expect(result.outcome).toBe("deferred");
    expect(result.pagesCompleted).toBe(8);
    expect(result.resumeLink).toBe(nextLinkFor(8));
    expect(result.deltaLink).toBeUndefined();
    // The pages it did walk are landed; only the cursor moves on.
    expect(result.events).toHaveLength(1600);
    expect(store.writes).toBe(0);
  });
  it("stops at the page budget when the clock never advances, so a huge drive still ends", async () => {
    const store = memCursorStore(null);
    // Fifty pages is ten times the production drive: far past the time budget at
    // a real page cost, and past the page cap even if a page were free.
    const { client, paths } = driveChain(50);
    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
      now: () => 0,
    });
    expect(paths).toHaveLength(20);
    expect(result.outcome).toBe("deferred");
    expect(result.pagesCompleted).toBe(20);
    expect(result.resumeLink).toBe(nextLinkFor(20));
  });
  it("keeps only the last occurrence of an item repeated within one page", async () => {
    const store = memCursorStore(null);
    const { client } = scriptedClient([
      () =>
        page(
          [
            fileItem({ id: "dup-1", name: "first.pdf" }),
            fileItem({ id: "dup-1", name: "second.pdf" }),
          ],
          { deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=final" },
        ),
    ]);

    const result = await walk({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
    });

    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({ kind: "file", itemId: "dup-1", name: "second.pdf" });
  });

  it("hands a page to its handler before requesting the next page, so no page outlives the work it caused", async () => {
    const store = memCursorStore(null);
    const secondPage = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=page-2";
    const handled: string[] = [];
    let handledWhenPage2Requested: string[] = [];
    const { client } = scriptedClient([
      () => page([fileItem({ id: "i1", name: "a.pdf" })], { nextLink: secondPage }),
      () => {
        // The whole point: page 1's changes are already handled and released
        // by the time page 2 is fetched, so peak memory is one page, not a drive.
        handledWhenPage2Requested = [...handled];
        return page([fileItem({ id: "i2", name: "b.pdf" })], {
          deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=final",
        });
      },
    ]);

    const result = await walkDelta({
      client,
      store,
      profile: makeProfile(),
      initialUrl: INITIAL_URL,
      pageBudget: 10,
      handlePage: (events) => {
        handled.push(...events.map((event) => event.itemId));
        return Promise.resolve();
      },
    });

    expect(handledWhenPage2Requested).toEqual(["i1"]);
    expect(handled).toEqual(["i1", "i2"]);
    expect(result.deltaLink).toBe(
      "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=final",
    );
  });

  it("stops before requesting Graph when the profile is already deleted", async () => {
    const store = memCursorStore(null);
    const { client, paths } = scriptedClient([]);

    const result = await walk({
      client,
      store,
      profile: makeProfile({
        guard: { tableName: "sync-profiles", userId: "u1", profileId: "p1" },
      }),
      initialUrl: INITIAL_URL,
      isProfileLive: () => Promise.resolve(false),
    });

    expect(result.outcome).toBe("cancelled");
    expect(result.pagesCompleted).toBe(0);
    expect(paths).toEqual([]);
    expect(store.writes).toBe(0);
  });

  it("re-reads liveness for each page and stops mid-walk when the profile is deleted, requesting no later page", async () => {
    const store = memCursorStore(null);
    const secondPage = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=page-2";
    const { client, paths } = scriptedClient([
      () => page([fileItem({ id: "i1", name: "a.pdf" })], { nextLink: secondPage }),
      () =>
        page([fileItem({ id: "i2", name: "b.pdf" })], {
          deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=done",
        }),
    ]);
    let live = true;
    const guardsChecked: string[] = [];

    const result = await walkDelta({
      client,
      store,
      profile: makeProfile({
        guard: { tableName: "sync-profiles", userId: "u1", profileId: "p1" },
      }),
      initialUrl: INITIAL_URL,
      pageBudget: 10,
      isProfileLive: (guard) => {
        guardsChecked.push(guard.profileId);
        return Promise.resolve(live);
      },
      handlePage: () => {
        live = false;
        return Promise.resolve();
      },
    });

    expect(guardsChecked.length).toBeGreaterThanOrEqual(2);
    expect(result.outcome).toBe("cancelled");
    expect(result.pagesCompleted).toBe(1);
    expect(paths).toEqual([INITIAL_URL]);
    expect(store.writes).toBe(0);
  });

  it("stops without writing the terminal cursor when the profile is deleted while its last page is handled", async () => {
    const store = memCursorStore(null);
    const { client } = scriptedClient([
      () =>
        page([fileItem({ id: "i1", name: "a.pdf" })], {
          deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=done",
        }),
    ]);
    let live = true;

    const result = await walkDelta({
      client,
      store,
      profile: makeProfile({
        guard: { tableName: "sync-profiles", userId: "u1", profileId: "p1" },
      }),
      initialUrl: INITIAL_URL,
      isProfileLive: () => Promise.resolve(live),
      handlePage: () => {
        live = false;
        return Promise.resolve();
      },
    });

    expect(result.outcome).toBe("cancelled");
    expect(result.deltaLink).toBeUndefined();
    expect(store.writes).toBe(0);
  });

  it("returns no resume link when the profile is deleted while a budget-exhausted page is handled", async () => {
    const store = memCursorStore(null);
    const secondPage = "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=page-2";
    const { client } = scriptedClient([
      () => page([fileItem({ id: "i1", name: "a.pdf" })], { nextLink: secondPage }),
    ]);
    let live = true;

    const result = await walkDelta({
      client,
      store,
      profile: makeProfile({
        guard: { tableName: "sync-profiles", userId: "u1", profileId: "p1" },
      }),
      initialUrl: INITIAL_URL,
      pageBudget: 1,
      isProfileLive: () => Promise.resolve(live),
      handlePage: () => {
        live = false;
        return Promise.resolve();
      },
    });

    expect(result.outcome).toBe("cancelled");
    expect(result.resumeLink).toBeUndefined();
  });
});
