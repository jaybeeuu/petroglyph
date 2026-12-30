import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { SyncProfile } from "@petroglyph/core";
import type {
  StagedChange,
  StagedChangeInput,
  StagedChangeLog,
  StagedIndexStore,
  StagedObjectStore,
  StagedRecord,
} from "@petroglyph/staging-contracts";
import { createFilesRouter, type FilesRouterVariables } from "./app.js";
import { encodeFeedCursor } from "./cursor.js";

const baseProfile: SyncProfile = {
  profileId: "p1",
  userId: "user-1",
  name: "Main",
  sourceFolderPath: "notes",
  pollingIntervalMinutes: 5,
  enabled: true,
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
};

function profile(overrides: Partial<SyncProfile> = {}): SyncProfile {
  return { ...baseProfile, ...overrides };
}

const stagedRecord: StagedRecord = {
  profileId: "p1",
  subscriptionId: "p1",
  itemId: "item-1",
  s3Key: "staging/v1/p1/notes/a.pdf",
  relativePath: "notes",
  name: "a.pdf",
  source: "onedrive",
  mimeType: "application/pdf",
  status: "staged",
  createdAt: "2026-09-01T00:00:00.000Z",
};

class MemoryIndex implements StagedIndexStore {
  readonly records = new Map<string, StagedRecord>();

  put(record: StagedRecord): void {
    this.records.set(`${record.profileId}\u0000${record.itemId}`, { ...record });
  }

  private key(profileId: string, itemId: string): string {
    return `${profileId}\u0000${itemId}`;
  }

  upsert(record: StagedRecord): Promise<void> {
    this.put(record);
    return Promise.resolve();
  }

  get(profileId: string, itemId: string): Promise<StagedRecord | null> {
    return Promise.resolve(this.records.get(this.key(profileId, itemId)) ?? null);
  }

  remove(profileId: string, itemId: string): Promise<void> {
    this.records.delete(this.key(profileId, itemId));
    return Promise.resolve();
  }

  removeMany(profileId: string, itemIds: readonly string[]): Promise<void> {
    for (const itemId of itemIds) {
      this.records.delete(this.key(profileId, itemId));
    }
    return Promise.resolve();
  }

  listUnderPath(profileId: string, path: string): Promise<StagedRecord[]> {
    return Promise.resolve(
      [...this.records.values()].filter(
        (r) =>
          r.profileId === profileId &&
          (r.relativePath === path || r.relativePath.startsWith(`${path}/`)),
      ),
    );
  }

  async removeUnderPath(profileId: string, path: string): Promise<void> {
    for (const record of await this.listUnderPath(profileId, path)) {
      this.records.delete(this.key(profileId, record.itemId));
    }
  }

  listByProfile(
    profileId: string,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<{ records: StagedRecord[]; nextCursor?: string }> {
    const ordered = [...this.records.values()]
      .filter((record) => record.profileId === profileId)
      .sort((left, right) => left.itemId.localeCompare(right.itemId));
    const cursor = options.cursor;
    const after =
      cursor === undefined ? ordered : ordered.filter((record) => record.itemId > cursor);
    const limit = options.limit ?? 1000;
    const page = after.slice(0, limit);
    const nextCursor = after.length > page.length ? page[page.length - 1]?.itemId : undefined;
    return Promise.resolve({
      records: page,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    });
  }
}

/** In-memory change log — the feed's only read path in these tests. */
class MemoryChangeLog implements StagedChangeLog {
  readonly changes: StagedChange[] = [];

  append(change: StagedChangeInput): Promise<{ status: "appended" | "duplicate" }> {
    if (this.changes.some((existing) => existing.changeId === change.changeId)) {
      return Promise.resolve({ status: "duplicate" });
    }
    this.changes.push({ ...change, seq: this.changes.length + 1 });
    return Promise.resolve({ status: "appended" });
  }

  read(options: { profileId: string; after?: number; limit?: number }): Promise<StagedChange[]> {
    const after = options.after ?? 0;
    return Promise.resolve(
      this.changes
        .filter((change) => change.profileId === options.profileId && change.seq > after)
        .sort((left, right) => left.seq - right.seq)
        .slice(0, options.limit ?? 100),
    );
  }
}

/** Stages one item the way the consumer does: a record plus its change-log row. */
async function stageItem(
  index: MemoryIndex,
  changeLog: MemoryChangeLog,
  options: { itemId: string; profileId?: string; name?: string; eTag?: string },
): Promise<void> {
  const profileId = options.profileId ?? "p1";
  const name = options.name ?? "a.pdf";
  const eTag = options.eTag ?? "etag-1";
  index.put({
    ...stagedRecord,
    profileId,
    subscriptionId: profileId,
    itemId: options.itemId,
    name,
    s3Key: `staging/v1/${profileId}/notes/${name}`,
  });
  await changeLog.append(
    createChange({
      profileId,
      subscriptionId: profileId,
      itemId: options.itemId,
      name,
      changeId: `${profileId}:${options.itemId}:file:${eTag}`,
      s3Key: `staging/v1/${profileId}/notes/${name}`,
    }),
  );
}

/** A stage row as the consumer writes it, for a record this test also staged. */
function createChange(overrides: Partial<StagedChangeInput> = {}): StagedChangeInput {
  return {
    profileId: "p1",
    subscriptionId: "p1",
    changeId: "p1:item-1:file:etag-1",
    itemId: "item-1",
    kind: "stage",
    relativePath: "notes",
    name: "a.pdf",
    mimeType: "application/pdf",
    s3Key: "staging/v1/p1/notes/a.pdf",
    recordedAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

function objectStoreSpy(): {
  objectStore: StagedObjectStore;
  presigned: { key: string }[];
} {
  const presigned: { key: string }[] = [];
  return {
    presigned,
    objectStore: {
      put() {
        return Promise.resolve({});
      },
      get() {
        return Promise.resolve(null);
      },
      delete() {
        return Promise.resolve();
      },
      deleteMany() {
        return Promise.resolve();
      },
      presignGet(key) {
        presigned.push({ key });
        return Promise.resolve(`https://presigned.example/${key}`);
      },
    },
  };
}

function buildApp(options: {
  profiles: SyncProfile[];
  index: MemoryIndex;
  objectStore: StagedObjectStore;
  /** Only the tests that assert feed contents stage changes; the rest read an empty log. */
  changeLog?: MemoryChangeLog;
}): { app: Hono<{ Variables: FilesRouterVariables }>; readProfile: ReturnType<typeof vi.fn> } {
  const readProfile = vi.fn((userId: string, profileId: string) => {
    const found = options.profiles.find(
      (candidate) => candidate.userId === userId && candidate.profileId === profileId,
    );
    return Promise.resolve(found === undefined ? null : { ...found });
  });
  const changeLog = options.changeLog ?? new MemoryChangeLog();
  const app = new Hono<{ Variables: FilesRouterVariables }>();
  app.use("*", async (c, next) => {
    c.set("userId", "user-1");
    await next();
  });
  app.route(
    "/",
    createFilesRouter({
      index: options.index,
      changeLog,
      objectStore: options.objectStore,
      readProfile,
    }),
  );
  return { app, readProfile };
}

describe("GET /profiles/:id/files feed", () => {
  it("answers 500 instead of a page that violates the contract the operation declares", async () => {
    const index = new MemoryIndex();
    const changeLog = new MemoryChangeLog();
    // The feed entry schema requires a non-empty name, so this page is one the
    // registry forbids; in `report` mode it fails the run instead of shipping.
    await stageItem(index, changeLog, { itemId: "item-1", name: "" });
    const { app } = buildApp({
      profiles: [profile()],
      index,
      changeLog,
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/p1/files");
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { code: "response_contract_mismatch" } });
  });

  it("serves the profile named in the path, not a profile found by a flag", async () => {
    const index = new MemoryIndex();
    const changeLog = new MemoryChangeLog();
    await stageItem(index, changeLog, { itemId: "item-1", profileId: "p1" });
    await stageItem(index, changeLog, { itemId: "item-2", profileId: "p2" });
    const { app } = buildApp({
      profiles: [profile({ profileId: "p1" }), profile({ profileId: "p2" })],
      index,
      changeLog,
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/p2/files");
    const body = (await res.json()) as { files: { itemId: string }[] };

    expect(res.status).toBe(200);
    expect(body.files.map((file) => file.itemId)).toEqual(["item-2"]);
  });

  it("answers 404 for a profile the caller does not own, and lists nothing from any other", async () => {
    const index = new MemoryIndex();
    const changeLog = new MemoryChangeLog();
    await stageItem(index, changeLog, { itemId: "item-1" });
    const { app } = buildApp({
      profiles: [profile()],
      index,
      changeLog,
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/unknown-profile/files");

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Profile not found" });
  });

  it("answers 410 with a branchable code once the profile is soft-deleted", async () => {
    const index = new MemoryIndex();
    const changeLog = new MemoryChangeLog();
    await stageItem(index, changeLog, { itemId: "item-1" });
    const { app } = buildApp({
      profiles: [profile({ deletedAt: "2026-11-21T00:00:00.000Z" })],
      index,
      changeLog,
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/p1/files");

    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ error: { code: "profile_deleted" } });
  });

  it("answers 410 for a deleted profile before it validates the query", async () => {
    const index = new MemoryIndex();
    const changeLog = new MemoryChangeLog();
    await stageItem(index, changeLog, { itemId: "item-1" });
    const { app } = buildApp({
      profiles: [profile({ deletedAt: "2026-11-21T00:00:00.000Z" })],
      index,
      changeLog,
      objectStore: objectStoreSpy().objectStore,
    });

    const badLimit = await app.request("/profiles/p1/files?limit=0");
    const emptyCursor = await app.request("/profiles/p1/files?after=");

    // The profile answers first: a 400 for the query would let the client clear
    // and persist its cursor before it ever reads the 410 that stops it.
    expect(badLimit.status).toBe(410);
    expect(emptyCursor.status).toBe(410);
  });

  it("answers 409 profile_inactive for a disabled profile instead of an empty feed", async () => {
    const index = new MemoryIndex();
    const changeLog = new MemoryChangeLog();
    await stageItem(index, changeLog, { itemId: "item-1" });
    const { app } = buildApp({
      profiles: [profile({ enabled: false })],
      index,
      changeLog,
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/p1/files");

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "profile_inactive" } });
    // READ-ONLY: the change log was read back as-is; the profile was never written.
    expect(changeLog.changes).toHaveLength(1);
  });

  it("serves the change log in seq order with cursor paging (M1, M7 monitor semantics)", async () => {
    const index = new MemoryIndex();
    const changeLog = new MemoryChangeLog();
    await stageItem(index, changeLog, { itemId: "item-2", name: "b.pdf" });
    await stageItem(index, changeLog, { itemId: "item-1", name: "a.pdf" });
    const { app } = buildApp({
      profiles: [profile()],
      index,
      changeLog,
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/p1/files?limit=1");
    const body = (await res.json()) as { files: { itemId: string }[]; nextToken: string | null };
    expect(res.status).toBe(200);
    // Appended first, served first — the order is the log's, not itemId's.
    expect(body.files.map((f) => f.itemId)).toEqual(["item-2"]);
    expect(body.nextToken).not.toBeNull();

    // A change logged after this page is served on the next one.
    await stageItem(index, changeLog, { itemId: "item-3", name: "c.pdf" });
    const next = await app.request(`/profiles/p1/files?after=1&limit=2`);
    const nextBody = (await next.json()) as {
      files: { itemId: string }[];
      nextToken: string | null;
    };
    expect(nextBody.files.map((f) => f.itemId)).toEqual(["item-1", "item-3"]);
  });

  it("serves a page after a raw change-log seq and returns 200", async () => {
    const index = new MemoryIndex();
    const changeLog = new MemoryChangeLog();
    await stageItem(index, changeLog, { itemId: "item-1" });
    await stageItem(index, changeLog, { itemId: "item-2" });
    await stageItem(index, changeLog, { itemId: "item-3" });
    const { app } = buildApp({
      profiles: [profile()],
      index,
      changeLog,
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/p1/files?after=2");

    expect(res.status).toBe(200);
    const body = (await res.json()) as { files: { itemId: string }[] };
    expect(body.files.map((file) => file.itemId)).toEqual(["item-3"]);
  });

  it("advances the page when the response cursor is echoed back as after", async () => {
    const index = new MemoryIndex();
    const changeLog = new MemoryChangeLog();
    await stageItem(index, changeLog, { itemId: "item-1", name: "a.pdf" });
    await stageItem(index, changeLog, { itemId: "item-2", name: "b.pdf" });
    await stageItem(index, changeLog, { itemId: "item-3", name: "c.pdf" });
    const { app } = buildApp({
      profiles: [profile()],
      index,
      changeLog,
      objectStore: objectStoreSpy().objectStore,
    });

    const first = await app.request("/profiles/p1/files?limit=2");
    const firstBody = (await first.json()) as {
      files: { itemId: string }[];
      nextToken: string | null;
    };
    const cursor = firstBody.nextToken;
    if (cursor === null) throw new Error("expected the first page to offer a next page");

    const second = await app.request(
      `/profiles/p1/files?limit=2&after=${encodeURIComponent(cursor)}`,
    );
    const secondBody = (await second.json()) as {
      files: { itemId: string }[];
      nextToken: string | null;
    };

    expect(second.status).toBe(200);
    expect(firstBody.files.map((file) => file.itemId)).toEqual(["item-1", "item-2"]);
    expect(secondBody.files.map((file) => file.itemId)).toEqual(["item-3"]);
    // The third page echoes the cursor it was given when the log is caught up, so
    // a polling client keeps its position.
    const third = await app.request(
      `/profiles/p1/files?limit=2&after=${encodeURIComponent(secondBody.nextToken ?? "")}`,
    );
    expect(await third.json()).toEqual({ files: [], nextToken: secondBody.nextToken });
  });

  it("rejects a parameter the feed does not declare, instead of restarting at page 1", async () => {
    const index = new MemoryIndex();
    const changeLog = new MemoryChangeLog();
    await stageItem(index, changeLog, { itemId: "item-1" });
    const { app } = buildApp({
      profiles: [profile()],
      index,
      changeLog,
      objectStore: objectStoreSpy().objectStore,
    });

    // `nextToken` was the query name before the feed paged by seq.
    const cursor = encodeFeedCursor({ profileId: "p1", seq: 1 });
    const res = await app.request(`/profiles/p1/files?nextToken=${encodeURIComponent(cursor)}`);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "Invalid files query" });
  });

  it("rejects a cursor from the old itemId-watermark format, so the client resets once", async () => {
    const { app } = buildApp({
      profiles: [profile()],
      index: new MemoryIndex(),
      objectStore: objectStoreSpy().objectStore,
    });

    // The shape a client stored before the change log existed: base64 of
    // {profileId, itemId}. It cannot resume a seq-paged feed, so it is a 400 and
    // the plugin clears it and drains once from the head.
    const legacy = Buffer.from(
      JSON.stringify({ profileId: "p1", itemId: "item-1" }),
      "utf8",
    ).toString("base64url");

    const res = await app.request(`/profiles/p1/files?after=${encodeURIComponent(legacy)}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid files cursor" });
  });

  it("rejects a cursor whose seq is outside the log's valid range as an invalid cursor", async () => {
    const { app } = buildApp({
      profiles: [profile()],
      index: new MemoryIndex(),
      objectStore: objectStoreSpy().objectStore,
    });

    for (const seq of [0, 10 ** 20 - 1, Number.MAX_SAFE_INTEGER + 1]) {
      const outOfRange = encodeFeedCursor({ profileId: "p1", seq });
      const res = await app.request(`/profiles/p1/files?after=${encodeURIComponent(outOfRange)}`);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid files cursor" });
    }
    for (const seq of ["0", String(10 ** 20 - 1), String(Number.MAX_SAFE_INTEGER + 1)]) {
      const res = await app.request(`/profiles/p1/files?after=${seq}`);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid files cursor" });
    }
  });

  it("serves an empty page for a cursor at the largest accepted seq and echoes it", async () => {
    const { app } = buildApp({
      profiles: [profile()],
      index: new MemoryIndex(),
      objectStore: objectStoreSpy().objectStore,
    });
    const cursor = encodeFeedCursor({ profileId: "p1", seq: Number.MAX_SAFE_INTEGER });

    const res = await app.request(`/profiles/p1/files?after=${String(Number.MAX_SAFE_INTEGER)}`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ files: [], nextToken: cursor });
  });

  it("rejects a cursor bound to a profile the user does not own (auth scoping)", async () => {
    const { app } = buildApp({
      profiles: [profile()],
      index: new MemoryIndex(),
      objectStore: objectStoreSpy().objectStore,
    });

    const foreign = encodeFeedCursor({ profileId: "p9", seq: 1 });
    const res = await app.request(`/profiles/p1/files?after=${encodeURIComponent(foreign)}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid files cursor" });
  });

  it("rejects a cursor bound to a profile other than the one in the path", async () => {
    const { app } = buildApp({
      profiles: [profile(), profile({ profileId: "p2" })],
      index: new MemoryIndex(),
      objectStore: objectStoreSpy().objectStore,
    });

    const otherProfile = encodeFeedCursor({ profileId: "p2", seq: 1 });
    const res = await app.request(`/profiles/p1/files?after=${encodeURIComponent(otherProfile)}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid files cursor" });
  });

  it("names the limit field when the feed limit is out of range", async () => {
    const { app } = buildApp({
      profiles: [profile()],
      index: new MemoryIndex(),
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/p1/files?limit=0");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "Invalid files query",
      details: [expect.objectContaining({ path: ["limit"] })],
    });
  });

  it("names the after field when the cursor is empty", async () => {
    const { app } = buildApp({
      profiles: [profile()],
      index: new MemoryIndex(),
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/p1/files?after=");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "Invalid files query",
      details: [expect.objectContaining({ path: ["after"] })],
    });
  });

  it("rejects a malformed cursor and an out-of-range limit", async () => {
    const { app } = buildApp({
      profiles: [profile()],
      index: new MemoryIndex(),
      objectStore: objectStoreSpy().objectStore,
    });

    expect((await app.request("/profiles/p1/files?after=not-a-cursor")).status).toBe(400);
    expect((await app.request("/profiles/p1/files?limit=0")).status).toBe(400);
    expect((await app.request("/profiles/p1/files?limit=101")).status).toBe(400);
    expect((await app.request("/profiles/p1/files?limit=abc")).status).toBe(400);
  });
});

describe("GET /profiles/:id/files/:itemId download", () => {
  it("resolves an owned staged record to a presigned entry (M5)", async () => {
    const index = new MemoryIndex();
    index.put(stagedRecord);
    const { objectStore, presigned } = objectStoreSpy();
    const { app } = buildApp({ profiles: [profile()], index, objectStore });

    const res = await app.request("/profiles/p1/files/item-1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      itemId: "item-1",
      name: "a.pdf",
      s3PresignedUrl: "https://presigned.example/staging/v1/p1/notes/a.pdf",
    });
    expect(presigned).toEqual([{ key: "staging/v1/p1/notes/a.pdf" }]);
  });

  it("returns 404 when the record belongs to another user's profile (M5)", async () => {
    const index = new MemoryIndex();
    index.put({ ...stagedRecord, profileId: "p-other" });
    const { app } = buildApp({
      profiles: [profile()],
      index,
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/p1/files/item-1");
    expect(res.status).toBe(404);
  });

  it("returns 404 for a deleted record and for an unknown user (M2, M6)", async () => {
    const index = new MemoryIndex();
    index.put(stagedRecord);
    const { app } = buildApp({
      profiles: [profile()],
      index,
      objectStore: objectStoreSpy().objectStore,
    });

    expect((await app.request("/profiles/p1/files/missing-item")).status).toBe(404);

    await index.remove("p1", "item-1");
    expect((await app.request("/profiles/p1/files/item-1")).status).toBe(404);

    const noProfiles = buildApp({ profiles: [], index, objectStore: objectStoreSpy().objectStore });
    expect((await noProfiles.app.request("/profiles/p1/files/item-1")).status).toBe(404);
  });

  it("answers 404 for a record another profile owns, or one that is gone", async () => {
    const index = new MemoryIndex();
    index.put({ ...stagedRecord, profileId: "p2" });
    const { app } = buildApp({
      profiles: [profile()],
      index,
      objectStore: objectStoreSpy().objectStore,
    });

    expect((await app.request("/profiles/p1/files/item-1")).status).toBe(404);
  });

  it("answers 404 for a profile the caller does not own", async () => {
    const index = new MemoryIndex();
    index.put(stagedRecord);
    const { app } = buildApp({
      profiles: [profile()],
      index,
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/unknown-profile/files/item-1");
    expect(res.status).toBe(404);
  });

  it("answers 410 once the profile is soft-deleted", async () => {
    const index = new MemoryIndex();
    index.put(stagedRecord);
    const { app } = buildApp({
      profiles: [profile({ deletedAt: "2026-11-21T00:00:00.000Z" })],
      index,
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/p1/files/item-1");
    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ error: { code: "profile_deleted" } });
  });

  it("returns 404 when the named profile is not sync-enabled (consistent with the feed gate)", async () => {
    const index = new MemoryIndex();
    index.put(stagedRecord);
    const { app } = buildApp({
      profiles: [profile({ enabled: false })],
      index,
      objectStore: objectStoreSpy().objectStore,
    });

    const res = await app.request("/profiles/p1/files/item-1");
    expect(res.status).toBe(404);
  });

  it("resolves the item under the profile named in the path when owned profiles share an itemId", async () => {
    const index = new MemoryIndex();
    index.put({ ...stagedRecord, profileId: "p2", s3Key: "staging/v1/p2/notes/a.pdf" });
    index.put({ ...stagedRecord, profileId: "p1", s3Key: "staging/v1/p1/notes/a.pdf" });
    const { objectStore, presigned } = objectStoreSpy();
    const { app } = buildApp({
      profiles: [profile({ profileId: "p2" }), profile()],
      index,
      objectStore,
    });

    const res = await app.request("/profiles/p1/files/item-1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      s3PresignedUrl: "https://presigned.example/staging/v1/p1/notes/a.pdf",
    });
    expect(presigned).toEqual([{ key: "staging/v1/p1/notes/a.pdf" }]);
  });
});
