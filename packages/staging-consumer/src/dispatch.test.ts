import { describe, expect, it, vi } from "vitest";
import type { SQSEvent, SQSRecord } from "aws-lambda";
import type { CloudEvent } from "@petroglyph/events";
import type {
  FileDeletedData,
  FileStagedData,
  LiveProfileGuard,
  StagedChangeLog,
} from "@petroglyph/staging-contracts";
import { createDispatchHandler } from "./dispatch.js";
import {
  createInMemoryChangeLog,
  createInMemoryIndexStore,
  createObjectStoreSpy,
  createSqsRecord,
  type InMemoryIndexStore,
} from "./test-support.js";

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

function createLiveProfileGuard(profileId: string): LiveProfileGuard {
  return { tableName: "sync-profiles", userId: "user-1", profileId };
}

function createSqsEvent(records: SQSRecord[]): SQSEvent {
  return { Records: records };
}

describe("createDispatchHandler", () => {
  it("applies each valid staged event once, preserving receipt order and ignoring redelivery", async () => {
    const store = createInMemoryIndexStore();
    const { objectStore } = createObjectStoreSpy();
    const changeLog = createInMemoryChangeLog();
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
    const store = createInMemoryIndexStore();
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
    const changeLog = createInMemoryChangeLog();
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
    const store = createInMemoryIndexStore({ failOnItemId: "poison" });
    const { objectStore } = createObjectStoreSpy();
    const log = vi.fn();
    const changeLog = createInMemoryChangeLog();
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
    expect(log).toHaveBeenCalledWith(
      "[dispatch] failed to apply messageId=message-2 (petroglyph.file.staged profileId=p1 itemId=poison changeType=created): Error",
    );
  });

  it("fails a malformed message without applying it and continues the batch", async () => {
    const store = createInMemoryIndexStore();
    const { objectStore } = createObjectStoreSpy();
    const log = vi.fn();
    const changeLog = createInMemoryChangeLog();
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
      "[dispatch] malformed staged_events message messageId=message-1: SyntaxError",
    );
    expect(log).toHaveBeenCalledWith(
      "[dispatch] malformed staged_events message messageId=message-2: does not match a registered file event",
    );
  });

  it("fails the message when the profile lookup finds no indexed row yet, so SQS retries instead of dropping the event", async () => {
    const store = createInMemoryIndexStore();
    const { objectStore } = createObjectStoreSpy();
    const log = vi.fn();
    const changeLog = createInMemoryChangeLog();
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
      "[dispatch] failed to apply messageId=message-1 (petroglyph.file.staged profileId=p1 itemId=item-1 changeType=created): Error",
    );
  });

  it("does not write a staged row when the profile is deleted", async () => {
    const store = createInMemoryIndexStore();
    const { objectStore } = createObjectStoreSpy();
    const changeLog = createInMemoryChangeLog();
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
    const store = createInMemoryIndexStore();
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
    const changeLog = createInMemoryChangeLog();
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
      "[dispatch] applied petroglyph.file.staged profileId=p1 itemId=item-1 changeType=created",
    );
    expect(log).toHaveBeenCalledWith(
      "[dispatch] applied petroglyph.file.deleted profileId=p1 itemId=item-2 changeType=deleted",
    );
  });

  it("skips a staged event whose profile is deleted between the liveness check and the write", async () => {
    let live = true;
    const store = createInMemoryIndexStore();
    const { objectStore } = createObjectStoreSpy();
    const log = vi.fn();
    const baseLog = createInMemoryChangeLog();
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
    const guardedIndex: InMemoryIndexStore = {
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
      "[dispatch] skipped petroglyph.file.staged profileId=p1 itemId=item-1: profile is deleted",
    );
  });

  it("skips a deleted event whose profile is deleted between the liveness check and the write", async () => {
    let live = true;
    const store = createInMemoryIndexStore();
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
    const baseLog = createInMemoryChangeLog();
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
      "[dispatch] skipped petroglyph.file.deleted profileId=p1 itemId=item-1: profile is deleted",
    );
  });

  it("does not apply a deleted event when the profile is already deleted", async () => {
    const store = createInMemoryIndexStore();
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
    const changeLog = createInMemoryChangeLog();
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
