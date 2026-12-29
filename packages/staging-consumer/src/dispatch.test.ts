import { describe, expect, it, vi } from "vitest";
import type { SQSEvent, SQSRecord } from "aws-lambda";
import type { CloudEvent } from "@petroglyph/events";
import type {
  FileDeletedData,
  FileStagedData,
  LiveProfileGuard,
  StagedChange,
  StagedChangeInput,
  StagedChangeLog,
  StagedIndexStore,
  StagedObjectStore,
  StagedRecord,
} from "@petroglyph/staging-contracts";
import { createDispatchHandler } from "./dispatch.js";

interface MemIndexStore extends StagedIndexStore {
  records: StagedRecord[];
}

/**
 * In-memory index store — unit fixture matching the interface contract.
 * `failOnItemId` lets a test simulate an apply that throws for one message
 * while the rest of the batch succeeds.
 */
function createMemIndexStore(options: { failOnItemId?: string } = {}): MemIndexStore {
  const records: StagedRecord[] = [];
  return {
    records,
    upsert(record) {
      if (record.itemId === options.failOnItemId) {
        return Promise.reject(new Error("index unavailable"));
      }
      const existing = records.findIndex(
        (r) => r.profileId === record.profileId && r.itemId === record.itemId,
      );
      if (existing >= 0) {
        records.splice(existing, 1, record);
      } else {
        records.push(record);
      }
      return Promise.resolve();
    },
    get(profileId, itemId) {
      return Promise.resolve(
        records.find((r) => r.profileId === profileId && r.itemId === itemId) ?? null,
      );
    },
    remove(profileId, itemId) {
      const index = records.findIndex((r) => r.profileId === profileId && r.itemId === itemId);
      if (index >= 0) records.splice(index, 1);
      return Promise.resolve();
    },
    removeMany(profileId, itemIds) {
      for (const itemId of itemIds) {
        const index = records.findIndex((r) => r.profileId === profileId && r.itemId === itemId);
        if (index >= 0) records.splice(index, 1);
      }
      return Promise.resolve();
    },
    listUnderPath(profileId, path) {
      return Promise.resolve(
        records.filter(
          (r) =>
            r.profileId === profileId &&
            (r.relativePath === path || r.relativePath.startsWith(`${path}/`)),
        ),
      );
    },
    listByProfile(profileId: string, listOptions: { limit?: number; cursor?: string } = {}) {
      const ordered = records
        .filter((record) => record.profileId === profileId)
        .sort((left, right) => left.itemId.localeCompare(right.itemId));
      const after =
        listOptions.cursor === undefined
          ? ordered
          : ordered.filter((record) => record.itemId > (listOptions.cursor ?? ""));
      const limit = listOptions.limit ?? 1000;
      const page = after.slice(0, limit);
      const nextCursor = after.length > page.length ? page[page.length - 1]?.itemId : undefined;
      return Promise.resolve({
        records: page,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      });
    },
    removeUnderPath(profileId, path) {
      const doomed = records.filter(
        (r) =>
          r.profileId === profileId &&
          (r.relativePath === path || r.relativePath.startsWith(`${path}/`)),
      );
      for (const record of doomed) {
        const index = records.indexOf(record);
        if (index >= 0) records.splice(index, 1);
      }
      return Promise.resolve();
    },
  };
}

/** In-memory change log honouring its contract: one row per change id. */
function createChangeLog(): StagedChangeLog & { changes: StagedChange[] } {
  const changes: StagedChange[] = [];
  return {
    changes,
    append(change: StagedChangeInput) {
      if (changes.some((existing) => existing.changeId === change.changeId)) {
        return Promise.resolve({ status: "duplicate" as const });
      }
      changes.push({ ...change, seq: changes.length + 1 });
      return Promise.resolve({ status: "appended" as const });
    },
    read() {
      return Promise.resolve(changes);
    },
  };
}

function createObjectStoreSpy(): { objectStore: StagedObjectStore; deletedKeys: string[] } {
  const deletedKeys: string[] = [];
  return {
    deletedKeys,
    objectStore: {
      put: () => Promise.resolve({}),
      get: () => Promise.resolve(null),
      delete: (key) => {
        deletedKeys.push(key);
        return Promise.resolve();
      },
      deleteMany: (keys) => {
        deletedKeys.push(...keys);
        return Promise.resolve();
      },
      presignGet: () => Promise.resolve(""),
    },
  };
}

function createStagedDocument(overrides: Partial<FileStagedData> = {}): CloudEvent<FileStagedData> {
  return {
    specversion: "1.0",
    id: "emission-1",
    source: "onedrive://profiles/p1",
    type: "petroglyph.file.staged",
    time: "2026-09-01T00:00:00.000Z",
    datacontenttype: "application/json",
    dataschema: "https://schemas.petroglyph.dev/file-staged/v1.json",
    subject: "files/item-1",
    data: {
      profileId: "p1",
      source: "onedrive",
      changeType: "created",
      itemId: "item-1",
      name: "a.pdf",
      relativePath: "notes",
      s3Key: "staging/v1/p1/notes/a.pdf",
      mimeType: "application/pdf",
      ...overrides,
    },
  };
}

function createDeletedDocument(
  overrides: Partial<FileDeletedData> = {},
): CloudEvent<FileDeletedData> {
  return {
    specversion: "1.0",
    id: "emission-2",
    source: "onedrive://profiles/p1",
    type: "petroglyph.file.deleted",
    time: "2026-09-01T00:00:00.000Z",
    datacontenttype: "application/json",
    dataschema: "https://schemas.petroglyph.dev/file-deleted/v1.json",
    subject: "files/item-1",
    data: {
      profileId: "p1",
      source: "onedrive",
      changeType: "deleted",
      itemId: "item-1",
      relativePath: "notes/a.pdf",
      s3Key: "staging/v1/p1/notes/a.pdf",
      ...overrides,
    },
  };
}

function createSqsRecord(body: string, messageId: string): SQSRecord {
  return {
    messageId,
    receiptHandle: `receipt-${messageId}`,
    body,
    attributes: {
      ApproximateReceiveCount: "1",
      SentTimestamp: "1",
      SenderId: "sender",
      ApproximateFirstReceiveTimestamp: "1",
    },
    messageAttributes: {},
    md5OfBody: "md5",
    eventSource: "aws:sqs",
    eventSourceARN: "arn:aws:sqs:eu-west-2:123456789012:petroglyph-staged-events-production.fifo",
    awsRegion: "eu-west-2",
  };
}

function createLiveProfileGuard(profileId: string): LiveProfileGuard {
  return { tableName: "sync-profiles", userId: "user-1", profileId };
}

function createSqsEvent(records: SQSRecord[]): SQSEvent {
  return { Records: records };
}

describe("createDispatchHandler", () => {
  it("applies each valid staged event once, preserving receipt order and ignoring redelivery", async () => {
    const store = createMemIndexStore();
    const { objectStore } = createObjectStoreSpy();
    const changeLog = createChangeLog();
    const handler = createDispatchHandler({
      index: store,
      objectStore,
      changeLog,
      findLiveProfile: (profileId) => Promise.resolve(createLiveProfileGuard(profileId)),
      log: () => undefined,
    });

    const response = await handler(
      createSqsEvent([
        createSqsRecord(JSON.stringify(createStagedDocument()), "message-1"),
        createSqsRecord(
          JSON.stringify(
            createStagedDocument({ itemId: "item-2", s3Key: "staging/v1/p1/notes/b.pdf" }),
          ),
          "message-2",
        ),
        createSqsRecord(JSON.stringify(createStagedDocument()), "message-3"),
      ]),
    );

    expect(response.batchItemFailures).toEqual([]);
    expect(store.records.map((r) => r.itemId)).toEqual(["item-1", "item-2"]);
    expect(store.records[0]).toMatchObject({
      profileId: "p1",
      s3Key: "staging/v1/p1/notes/a.pdf",
      relativePath: "notes",
      name: "a.pdf",
      status: "staged",
    });
  });

  it("removes the record and deletes the S3 object for a valid deleted event", async () => {
    const store = createMemIndexStore();
    store.records.push({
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
    });
    const { objectStore, deletedKeys } = createObjectStoreSpy();
    const changeLog = createChangeLog();
    const handler = createDispatchHandler({
      index: store,
      objectStore,
      changeLog,
      findLiveProfile: (profileId) => Promise.resolve(createLiveProfileGuard(profileId)),
      log: () => undefined,
    });

    const response = await handler(
      createSqsEvent([createSqsRecord(JSON.stringify(createDeletedDocument()), "message-1")]),
    );

    expect(response.batchItemFailures).toEqual([]);
    expect(store.records).toEqual([]);
    expect(deletedKeys).toEqual(["staging/v1/p1/notes/a.pdf"]);
  });

  it("fails only the message whose apply throws, applying the rest of the batch", async () => {
    const store = createMemIndexStore({ failOnItemId: "poison" });
    const { objectStore } = createObjectStoreSpy();
    const log = vi.fn();
    const changeLog = createChangeLog();
    const handler = createDispatchHandler({
      index: store,
      objectStore,
      changeLog,
      findLiveProfile: (profileId) => Promise.resolve(createLiveProfileGuard(profileId)),
      log,
    });

    const response = await handler(
      createSqsEvent([
        createSqsRecord(JSON.stringify(createStagedDocument()), "message-1"),
        createSqsRecord(
          JSON.stringify(
            createStagedDocument({ itemId: "poison", s3Key: "staging/v1/p1/poison.pdf" }),
          ),
          "message-2",
        ),
        createSqsRecord(
          JSON.stringify(
            createStagedDocument({ itemId: "item-2", s3Key: "staging/v1/p1/notes/b.pdf" }),
          ),
          "message-3",
        ),
      ]),
    );

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-2" }]);
    expect(store.records.map((r) => r.itemId)).toEqual(["item-1", "item-2"]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("message-2"));
  });

  it("fails a malformed message without applying it and continues the batch", async () => {
    const store = createMemIndexStore();
    const { objectStore } = createObjectStoreSpy();
    const log = vi.fn();
    const changeLog = createChangeLog();
    const handler = createDispatchHandler({
      index: store,
      objectStore,
      changeLog,
      findLiveProfile: (profileId) => Promise.resolve(createLiveProfileGuard(profileId)),
      log,
    });

    const response = await handler(
      createSqsEvent([
        createSqsRecord("not-json{", "message-1"),
        createSqsRecord(JSON.stringify({ specversion: "1.0" }), "message-2"),
        createSqsRecord(JSON.stringify(createStagedDocument()), "message-3"),
      ]),
    );

    expect(response.batchItemFailures).toEqual([
      { itemIdentifier: "message-1" },
      { itemIdentifier: "message-2" },
    ]);
    expect(store.records.map((r) => r.itemId)).toEqual(["item-1"]);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("malformed staged_events message messageId=message-1"),
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("malformed staged_events message messageId=message-2"),
    );
  });

  it("fails the message when the profile lookup finds no indexed row yet, so SQS retries instead of dropping the event", async () => {
    const store = createMemIndexStore();
    const { objectStore } = createObjectStoreSpy();
    const log = vi.fn();
    const changeLog = createChangeLog();
    const handler = createDispatchHandler({
      index: store,
      objectStore,
      changeLog,
      findLiveProfile: () => Promise.reject(new Error("profileId-index has not replicated p1 yet")),
      log,
    });

    const response = await handler(
      createSqsEvent([createSqsRecord(JSON.stringify(createStagedDocument()), "message-1")]),
    );

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: "message-1" }]);
    expect(store.records).toEqual([]);
    expect(changeLog.changes).toEqual([]);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("failed to apply messageId=message-1"),
    );
  });

  it("does not write a staged row when the profile is deleted", async () => {
    const store = createMemIndexStore();
    const { objectStore } = createObjectStoreSpy();
    const changeLog = createChangeLog();
    const handler = createDispatchHandler({
      index: store,
      objectStore,
      changeLog,
      findLiveProfile: () => Promise.resolve(null),
      log: () => undefined,
    });

    const response = await handler(
      createSqsEvent([createSqsRecord(JSON.stringify(createStagedDocument()), "message-1")]),
    );

    expect(response.batchItemFailures).toEqual([]);
    expect(store.records).toEqual([]);
  });

  it("logs the identity of every applied event", async () => {
    const store = createMemIndexStore();
    store.records.push({
      profileId: "p1",
      subscriptionId: "p1",
      itemId: "item-2",
      s3Key: "staging/v1/p1/notes/b.pdf",
      relativePath: "notes/b.pdf",
      name: "b.pdf",
      source: "onedrive",
      mimeType: "application/pdf",
      status: "staged",
      createdAt: "2026-09-01T00:00:00.000Z",
    });
    const { objectStore } = createObjectStoreSpy();
    const log = vi.fn();
    const changeLog = createChangeLog();
    const handler = createDispatchHandler({
      index: store,
      objectStore,
      changeLog,
      findLiveProfile: (profileId) => Promise.resolve(createLiveProfileGuard(profileId)),
      log,
    });

    await handler(
      createSqsEvent([
        createSqsRecord(JSON.stringify(createStagedDocument()), "message-1"),
        createSqsRecord(
          JSON.stringify(
            createDeletedDocument({
              itemId: "item-2",
              relativePath: "notes/b.pdf",
              s3Key: "staging/v1/p1/notes/b.pdf",
            }),
          ),
          "message-2",
        ),
      ]),
    );

    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("profileId=p1 itemId=item-1 changeType=created"),
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("profileId=p1 itemId=item-2 changeType=deleted"),
    );
  });

  it("skips a staged event whose profile is deleted between the liveness check and the write", async () => {
    let live = true;
    const store = createMemIndexStore();
    const { objectStore } = createObjectStoreSpy();
    const log = vi.fn();
    const baseLog = createChangeLog();
    const changeLog: StagedChangeLog = {
      append(change, guard) {
        if (guard !== undefined && !live) {
          return Promise.resolve({ status: "profile-deleted" as const });
        }
        return baseLog.append(change);
      },
      read(options) {
        return baseLog.read(options);
      },
    };
    const guardedIndex: MemIndexStore = {
      ...store,
      upsert(record, guard) {
        if (guard !== undefined && !live) {
          return Promise.resolve();
        }
        return store.upsert(record);
      },
    };
    const handler = createDispatchHandler({
      index: guardedIndex,
      objectStore,
      changeLog,
      findLiveProfile: (profileId) => {
        const guard = createLiveProfileGuard(profileId);
        live = false;
        return Promise.resolve(guard);
      },
      log,
    });

    const response = await handler(
      createSqsEvent([createSqsRecord(JSON.stringify(createStagedDocument()), "message-1")]),
    );

    expect(response.batchItemFailures).toEqual([]);
    expect(store.records).toEqual([]);
    expect(baseLog.changes).toEqual([]);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("skipped petroglyph.file.staged profileId=p1 itemId=item-1"),
    );
  });

  it("skips a deleted event whose profile is deleted between the liveness check and the write", async () => {
    let live = true;
    const store = createMemIndexStore();
    store.records.push({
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
    });
    const { objectStore } = createObjectStoreSpy();
    const log = vi.fn();
    const baseLog = createChangeLog();
    const changeLog: StagedChangeLog = {
      append(change, guard) {
        if (guard !== undefined && !live) {
          return Promise.resolve({ status: "profile-deleted" as const });
        }
        return baseLog.append(change);
      },
      read(options) {
        return baseLog.read(options);
      },
    };
    const handler = createDispatchHandler({
      index: store,
      objectStore,
      changeLog,
      findLiveProfile: (profileId) => {
        const guard = createLiveProfileGuard(profileId);
        live = false;
        return Promise.resolve(guard);
      },
      log,
    });

    const response = await handler(
      createSqsEvent([createSqsRecord(JSON.stringify(createDeletedDocument()), "message-1")]),
    );

    expect(response.batchItemFailures).toEqual([]);
    expect(baseLog.changes).toEqual([]);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("skipped petroglyph.file.deleted profileId=p1 itemId=item-1"),
    );
  });

  it("does not apply a deleted event when the profile is already deleted", async () => {
    const store = createMemIndexStore();
    store.records.push({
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
    });
    const { objectStore, deletedKeys } = createObjectStoreSpy();
    const changeLog = createChangeLog();
    const handler = createDispatchHandler({
      index: store,
      objectStore,
      changeLog,
      findLiveProfile: () => Promise.resolve(null),
      log: () => undefined,
    });

    const response = await handler(
      createSqsEvent([createSqsRecord(JSON.stringify(createDeletedDocument()), "message-1")]),
    );

    expect(response.batchItemFailures).toEqual([]);
    expect(store.records.map((record) => record.itemId)).toEqual(["item-1"]);
    expect(deletedKeys).toEqual([]);
    expect(changeLog.changes).toEqual([]);
  });
});
