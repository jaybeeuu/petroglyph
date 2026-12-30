import { describe, expect, it } from "vitest";
import type {
  StagedIndexStore,
  StagedObjectStore,
  StagedRecord,
} from "@petroglyph/staging-contracts";
import {
  PURGE_OBJECT_BUDGET,
  purgeStagedStorageForProfile,
  type DeltaCursorPurgeStore,
  type EventLogPurgeStore,
  type StagedChangePurgeStore,
} from "./profile-purge.js";

function createStagedRecord(
  overrides: Partial<StagedRecord> & { profileId: string; itemId: string; s3Key: string },
): StagedRecord {
  return {
    subscriptionId: overrides.profileId,
    relativePath: "notes",
    name: `${overrides.itemId}.pdf`,
    source: "onedrive",
    mimeType: "application/pdf",
    status: "staged",
    createdAt: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

interface PurgeFixtureOptions {
  stagedChangeRows?: { profileId: string; keys: string[] }[];
  eventLogRows?: { source: string; ids: string[] }[];
  deltaCursorProfiles?: string[];
  failObjectDelete?: (key: string) => boolean;
}

/**
 * The purge's ports over shared in-memory state, with one operation log so a
 * test can prove the order of the deletes as well as their result.
 */
interface PurgeFixture {
  index: StagedIndexStore;
  objectStore: StagedObjectStore;
  stagedChanges: StagedChangePurgeStore;
  eventLog: EventLogPurgeStore;
  deltaCursors: DeltaCursorPurgeStore;
  /** Every delete the purge issued, in the order it issued it. */
  operations: string[];
  remainingRows: (profileId: string) => StagedRecord[];
  objectKeys: () => string[];
  remainingChangeRows: (profileId: string) => string[];
  remainingEventIds: (source: string) => string[];
  remainingDeltaCursorProfiles: () => string[];
}

function createPurgeFixture(
  records: StagedRecord[],
  objectKeys: string[],
  options: PurgeFixtureOptions = {},
): PurgeFixture {
  const rows = new Map(records.map((record) => [`${record.profileId}/${record.itemId}`, record]));
  const objects = new Set(objectKeys);
  const changePartitions = new Map(
    (options.stagedChangeRows ?? []).map(({ profileId, keys }) => [profileId, [...keys]]),
  );
  const eventPartitions = new Map(
    (options.eventLogRows ?? []).map(({ source, ids }) => [source, [...ids]]),
  );
  const deltaCursorProfiles = new Set(options.deltaCursorProfiles ?? []);
  const operations: string[] = [];

  const index: StagedIndexStore = {
    listByProfile: (profileId, listOptions = {}) => {
      const ordered = [...rows.values()]
        .filter((record) => record.profileId === profileId)
        .sort((left, right) => left.itemId.localeCompare(right.itemId));
      const cursor = listOptions.cursor;
      const after =
        cursor === undefined ? ordered : ordered.filter((record) => record.itemId > cursor);
      const limit = listOptions.limit ?? 1000;
      const page = after.slice(0, limit);
      const nextCursor = after.length > page.length ? page[page.length - 1]?.itemId : undefined;
      return Promise.resolve({
        records: page,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      });
    },
    get: (profileId, itemId): Promise<StagedRecord | null> =>
      Promise.resolve(rows.get(`${profileId}/${itemId}`) ?? null),
    upsert: (record): Promise<void> => {
      rows.set(`${record.profileId}/${record.itemId}`, record);
      return Promise.resolve();
    },
    remove(profileId, itemId): Promise<void> {
      operations.push(`delete-row:${itemId}`);
      rows.delete(`${profileId}/${itemId}`);
      return Promise.resolve();
    },
    removeMany(profileId, itemIds): Promise<void> {
      if (itemIds.length === 0) {
        return Promise.resolve();
      }
      operations.push(`delete-rows:${itemIds.join(",")}`);
      for (const itemId of itemIds) {
        rows.delete(`${profileId}/${itemId}`);
      }
      return Promise.resolve();
    },
    listUnderPath: (): Promise<StagedRecord[]> =>
      Promise.reject(new Error("the purge does not list under a path")),
    removeUnderPath: (): Promise<void> =>
      Promise.reject(new Error("the purge does not remove under a path")),
  };

  const objectStore: StagedObjectStore = {
    delete: (key): Promise<void> => {
      operations.push(`delete-object:${key}`);
      if (options.failObjectDelete?.(key) === true) {
        return Promise.reject(new Error(`failed to delete object ${key}`));
      }
      objects.delete(key);
      return Promise.resolve();
    },
    deleteMany: (keys): Promise<void> => {
      operations.push(`delete-objects:${keys.join(",")}`);
      const failed = keys.filter((key) => options.failObjectDelete?.(key) === true);
      for (const key of keys) {
        if (!failed.includes(key)) {
          objects.delete(key);
        }
      }
      const firstFailed = failed[0];
      if (firstFailed !== undefined) {
        return Promise.reject(new Error(`failed to delete object ${firstFailed}`));
      }
      return Promise.resolve();
    },
    get: (): Promise<null> => Promise.resolve(null),
    put: (): Promise<never> => Promise.reject(new Error("the purge never writes an object")),
    presignGet: (): Promise<never> => Promise.reject(new Error("the purge never presigns")),
  };

  const stagedChanges: StagedChangePurgeStore = {
    purgeProfile: (profileId, purgeOptions = {}) => {
      const remaining = changePartitions.get(profileId) ?? [];
      const limit = purgeOptions.limit ?? 100;
      const deleting = remaining.slice(0, Math.max(0, limit));
      for (const key of deleting) {
        operations.push(`delete-change-row:${key}`);
      }
      const rest = remaining.slice(deleting.length);
      if (rest.length === 0) {
        changePartitions.delete(profileId);
      } else {
        changePartitions.set(profileId, rest);
      }
      return Promise.resolve(rest.length > 0 ? { status: "exhausted" } : { status: "complete" });
    },
  };

  const eventLog: EventLogPurgeStore = {
    deleteBySource: (source, purgeOptions = {}) => {
      const remaining = eventPartitions.get(source) ?? [];
      const limit = purgeOptions.limit ?? 100;
      const deleting = remaining.slice(0, Math.max(0, limit));
      for (const id of deleting) {
        operations.push(`delete-event-row:${source}/${id}`);
      }
      const rest = remaining.slice(deleting.length);
      if (rest.length === 0) {
        eventPartitions.delete(source);
      } else {
        eventPartitions.set(source, rest);
      }
      return Promise.resolve(rest.length > 0 ? { status: "exhausted" } : { status: "complete" });
    },
  };

  const deltaCursors: DeltaCursorPurgeStore = {
    delete: (profileId) => {
      operations.push(`delete-delta-cursor:${profileId}`);
      deltaCursorProfiles.delete(profileId);
      return Promise.resolve();
    },
  };

  return {
    index,
    objectStore,
    stagedChanges,
    eventLog,
    deltaCursors,
    operations,
    remainingRows: (profileId) =>
      [...rows.values()].filter((record) => record.profileId === profileId),
    objectKeys: () => [...objects],
    remainingChangeRows: (profileId) => [...(changePartitions.get(profileId) ?? [])],
    remainingEventIds: (source) => [...(eventPartitions.get(source) ?? [])],
    remainingDeltaCursorProfiles: () => [...deltaCursorProfiles],
  };
}

describe("purgeStagedStorageForProfile", () => {
  it("deletes each staged object before the row that names it", async () => {
    const fixture = createPurgeFixture(
      [
        createStagedRecord({
          profileId: "p1",
          itemId: "item-1",
          s3Key: "staging/v1/p1/notes/item-1.pdf",
        }),
        createStagedRecord({
          profileId: "p1",
          itemId: "item-2",
          s3Key: "staging/v1/p1/reports/item-2.pdf",
        }),
      ],
      ["staging/v1/p1/notes/item-1.pdf", "staging/v1/p1/reports/item-2.pdf"],
    );

    const outcome = await purgeStagedStorageForProfile(fixture, "p1");

    expect(outcome).toEqual({ status: "complete" });
    expect(fixture.operations).toEqual([
      "delete-delta-cursor:p1",
      "delete-objects:staging/v1/p1/notes/item-1.pdf,staging/v1/p1/reports/item-2.pdf",
      "delete-rows:item-1,item-2",
    ]);
    expect(fixture.objectKeys()).toEqual([]);
    expect(fixture.remainingRows("p1")).toEqual([]);
  });

  it("deletes the object before its row across pages", async () => {
    const fixture = createPurgeFixture(
      [
        createStagedRecord({
          profileId: "p1",
          itemId: "item-1",
          s3Key: "staging/v1/p1/notes/item-1.pdf",
        }),
        createStagedRecord({
          profileId: "p1",
          itemId: "item-2",
          s3Key: "staging/v1/p1/notes/item-2.pdf",
        }),
      ],
      ["staging/v1/p1/notes/item-1.pdf", "staging/v1/p1/notes/item-2.pdf"],
    );

    const outcome = await purgeStagedStorageForProfile({ ...fixture, pageSize: 1 }, "p1");

    expect(outcome).toEqual({ status: "complete" });
    expect(fixture.operations).toEqual([
      "delete-delta-cursor:p1",
      "delete-objects:staging/v1/p1/notes/item-1.pdf",
      "delete-rows:item-1",
      "delete-objects:staging/v1/p1/notes/item-2.pdf",
      "delete-rows:item-2",
    ]);
  });

  it("rejects a partial object batch without deleting its rows, and the next pass converges", async () => {
    const secondKey = "staging/v1/p1/notes/item-2.pdf";
    let failedOnce = false;
    const fixture = createPurgeFixture(
      [
        createStagedRecord({
          profileId: "p1",
          itemId: "item-1",
          s3Key: "staging/v1/p1/notes/item-1.pdf",
        }),
        createStagedRecord({ profileId: "p1", itemId: "item-2", s3Key: secondKey }),
      ],
      ["staging/v1/p1/notes/item-1.pdf", secondKey],
      {
        failObjectDelete: (key) => {
          if (key !== secondKey || failedOnce) {
            return false;
          }
          failedOnce = true;
          return true;
        },
      },
    );

    await expect(purgeStagedStorageForProfile(fixture, "p1")).rejects.toThrow(
      `failed to delete object ${secondKey}`,
    );

    expect(fixture.operations).toEqual([
      "delete-delta-cursor:p1",
      `delete-objects:staging/v1/p1/notes/item-1.pdf,${secondKey}`,
    ]);
    expect(fixture.remainingRows("p1").map((record) => record.itemId)).toEqual([
      "item-1",
      "item-2",
    ]);
    expect(fixture.objectKeys()).toEqual([secondKey]);

    const replay = await purgeStagedStorageForProfile(fixture, "p1");

    expect(replay).toEqual({ status: "complete" });
    expect(fixture.operations.slice(2)).toEqual([
      "delete-delta-cursor:p1",
      `delete-objects:staging/v1/p1/notes/item-1.pdf,${secondKey}`,
      "delete-rows:item-1,item-2",
    ]);
    expect(fixture.remainingRows("p1")).toEqual([]);
    expect(fixture.objectKeys()).toEqual([]);
  });

  it("leaves another profile's rows and objects alone", async () => {
    const keptObject = "staging/v1/p2/notes/item-1.pdf";
    const fixture = createPurgeFixture(
      [
        createStagedRecord({
          profileId: "p1",
          itemId: "item-1",
          s3Key: "staging/v1/p1/notes/item-1.pdf",
        }),
        createStagedRecord({ profileId: "p2", itemId: "item-1", s3Key: keptObject }),
      ],
      ["staging/v1/p1/notes/item-1.pdf", keptObject],
    );

    await purgeStagedStorageForProfile(fixture, "p1");

    expect(fixture.remainingRows("p2")).toHaveLength(1);
    expect(fixture.objectKeys()).toEqual([keptObject]);
    expect(fixture.operations.join("\n")).not.toContain(`delete-object:${keptObject}`);
  });

  it("never deletes a staged object whose key belongs to another profile's prefix", async () => {
    const foreignKey = "staging/v1/p2/notes/item-1.pdf";
    const fixture = createPurgeFixture(
      [createStagedRecord({ profileId: "p1", itemId: "item-1", s3Key: foreignKey })],
      [foreignKey],
    );

    await purgeStagedStorageForProfile(fixture, "p1");

    // The object is never touched, but the row still goes: it is unreachable
    // garbage, and leaving it would keep the pass short of zero for ever.
    expect(fixture.operations).toEqual(["delete-delta-cursor:p1", "delete-rows:item-1"]);
    expect(fixture.objectKeys()).toEqual([foreignKey]);
    expect(fixture.remainingRows("p1")).toEqual([]);
  });

  it("bounds prefix-mismatched row deletes to the budget and hands off the rest", async () => {
    const foreignKeys = ["a", "b", "c"].map((name) => `staging/v1/p2/notes/${name}.pdf`);
    const fixture = createPurgeFixture(
      foreignKeys.map((s3Key, position) =>
        createStagedRecord({ profileId: "p1", itemId: `item-${position + 1}`, s3Key }),
      ),
      foreignKeys,
    );

    const firstPass = await purgeStagedStorageForProfile({ ...fixture, objectBudget: 2 }, "p1");

    expect(firstPass).toEqual({ status: "exhausted" });
    expect(fixture.remainingRows("p1").map((record) => record.itemId)).toEqual(["item-3"]);
    expect(fixture.objectKeys()).toEqual(foreignKeys);
    expect(
      fixture.operations.filter((operation) => operation.startsWith("delete-objects:")),
    ).toEqual([]);

    const secondPass = await purgeStagedStorageForProfile({ ...fixture, objectBudget: 2 }, "p1");

    expect(secondPass).toEqual({ status: "complete" });
    expect(fixture.remainingRows("p1")).toEqual([]);
    expect(fixture.objectKeys()).toEqual(foreignKeys);
  });

  it("removes staged changes, event-log rows and the delta cursor before staged objects and rows", async () => {
    const fixture = createPurgeFixture(
      [
        createStagedRecord({
          profileId: "p1",
          itemId: "item-1",
          s3Key: "staging/v1/p1/notes/item-1.pdf",
        }),
        createStagedRecord({
          profileId: "p1",
          itemId: "item-2",
          s3Key: "staging/v1/p1/notes/item-2.pdf",
        }),
      ],
      ["staging/v1/p1/notes/item-1.pdf", "staging/v1/p1/notes/item-2.pdf"],
      {
        stagedChangeRows: [
          { profileId: "p1", keys: ["!seq", "~change#change-1", "00000000000000000001"] },
        ],
        eventLogRows: [{ source: "onedrive://profiles/p1", ids: ["event-1", "event-2"] }],
        deltaCursorProfiles: ["p1"],
      },
    );

    const outcome = await purgeStagedStorageForProfile(fixture, "p1");

    expect(outcome).toEqual({ status: "complete" });
    expect(fixture.operations).toEqual([
      "delete-change-row:!seq",
      "delete-change-row:~change#change-1",
      "delete-change-row:00000000000000000001",
      "delete-event-row:onedrive://profiles/p1/event-1",
      "delete-event-row:onedrive://profiles/p1/event-2",
      "delete-delta-cursor:p1",
      "delete-objects:staging/v1/p1/notes/item-1.pdf,staging/v1/p1/notes/item-2.pdf",
      "delete-rows:item-1,item-2",
    ]);
    expect(fixture.remainingChangeRows("p1")).toEqual([]);
    expect(fixture.remainingEventIds("onedrive://profiles/p1")).toEqual([]);
    expect(fixture.remainingDeltaCursorProfiles()).toEqual([]);
    expect(fixture.remainingRows("p1")).toEqual([]);
    expect(fixture.objectKeys()).toEqual([]);
  });

  it("stops at the staged-change row budget before touching staged rows, and the next pass completes", async () => {
    const objectKey = "staging/v1/p1/notes/item-1.pdf";
    const fixture = createPurgeFixture(
      [createStagedRecord({ profileId: "p1", itemId: "item-1", s3Key: objectKey })],
      [objectKey],
      {
        stagedChangeRows: [{ profileId: "p1", keys: ["change-1", "change-2", "change-3"] }],
      },
    );

    const firstPass = await purgeStagedStorageForProfile({ ...fixture, rowBudget: 2 }, "p1");

    expect(firstPass).toEqual({ status: "exhausted" });
    expect(fixture.operations).toEqual([
      "delete-change-row:change-1",
      "delete-change-row:change-2",
    ]);
    expect(fixture.remainingChangeRows("p1")).toEqual(["change-3"]);
    expect(fixture.remainingRows("p1")).toHaveLength(1);
    expect(fixture.objectKeys()).toEqual([objectKey]);

    const secondPass = await purgeStagedStorageForProfile({ ...fixture, rowBudget: 2 }, "p1");

    expect(secondPass).toEqual({ status: "complete" });
    expect(fixture.operations.slice(2)).toEqual([
      "delete-change-row:change-3",
      "delete-delta-cursor:p1",
      `delete-objects:${objectKey}`,
      "delete-rows:item-1",
    ]);
    expect(fixture.remainingChangeRows("p1")).toEqual([]);
    expect(fixture.remainingRows("p1")).toEqual([]);
    expect(fixture.objectKeys()).toEqual([]);
  });

  it("stops at the event-log row budget before the delta cursor and staged rows, and the next pass completes", async () => {
    const objectKey = "staging/v1/p1/notes/item-1.pdf";
    const eventSource = "onedrive://profiles/p1";
    const fixture = createPurgeFixture(
      [createStagedRecord({ profileId: "p1", itemId: "item-1", s3Key: objectKey })],
      [objectKey],
      {
        eventLogRows: [{ source: eventSource, ids: ["event-1", "event-2", "event-3"] }],
        deltaCursorProfiles: ["p1"],
      },
    );

    const firstPass = await purgeStagedStorageForProfile({ ...fixture, rowBudget: 2 }, "p1");

    expect(firstPass).toEqual({ status: "exhausted" });
    expect(fixture.operations).toEqual([
      "delete-event-row:onedrive://profiles/p1/event-1",
      "delete-event-row:onedrive://profiles/p1/event-2",
    ]);
    expect(fixture.remainingEventIds(eventSource)).toEqual(["event-3"]);
    expect(fixture.remainingDeltaCursorProfiles()).toEqual(["p1"]);
    expect(fixture.remainingRows("p1")).toHaveLength(1);
    expect(fixture.objectKeys()).toEqual([objectKey]);

    const secondPass = await purgeStagedStorageForProfile({ ...fixture, rowBudget: 2 }, "p1");

    expect(secondPass).toEqual({ status: "complete" });
    expect(fixture.operations.slice(2)).toEqual([
      "delete-event-row:onedrive://profiles/p1/event-3",
      "delete-delta-cursor:p1",
      `delete-objects:${objectKey}`,
      "delete-rows:item-1",
    ]);
    expect(fixture.remainingEventIds(eventSource)).toEqual([]);
    expect(fixture.remainingDeltaCursorProfiles()).toEqual([]);
    expect(fixture.remainingRows("p1")).toEqual([]);
    expect(fixture.objectKeys()).toEqual([]);
  });

  it("stops at the object budget and the next pass reaches zero", async () => {
    const keys = ["a", "b", "c"].map((name) => `staging/v1/p1/notes/${name}.pdf`);
    const fixture = createPurgeFixture(
      keys.map((s3Key, position) =>
        createStagedRecord({ profileId: "p1", itemId: `item-${position + 1}`, s3Key }),
      ),
      keys,
    );

    const firstPass = await purgeStagedStorageForProfile({ ...fixture, objectBudget: 2 }, "p1");

    expect(firstPass).toEqual({ status: "exhausted" });
    expect(fixture.remainingRows("p1")).toHaveLength(1);

    const secondPass = await purgeStagedStorageForProfile(fixture, "p1");

    expect(secondPass).toEqual({ status: "complete" });
    expect(fixture.remainingRows("p1")).toEqual([]);
    expect(fixture.objectKeys()).toEqual([]);
    // Each key was deleted exactly once across the two passes.
    const objectDeletes = fixture.operations
      .filter((operation) => operation.startsWith("delete-objects:"))
      .flatMap((operation) => operation.slice("delete-objects:".length).split(","));
    expect(objectDeletes).toEqual(keys);
  });

  it("completes a profile larger than three times the old 100-object budget in one batched pass", async () => {
    const objectCount = 301;
    const records = Array.from({ length: objectCount }, (_, position) => {
      const suffix = String(position + 1).padStart(3, "0");
      return createStagedRecord({
        profileId: "p1",
        itemId: `item-${suffix}`,
        s3Key: `staging/v1/p1/notes/item-${suffix}.pdf`,
      });
    });
    const fixture = createPurgeFixture(
      records,
      records.map((record) => record.s3Key),
    );

    const outcome = await purgeStagedStorageForProfile(fixture, "p1");

    expect(objectCount).toBeGreaterThan(3 * 100);
    expect(objectCount).toBeLessThanOrEqual(PURGE_OBJECT_BUDGET);
    expect(outcome).toEqual({ status: "complete" });
    expect(
      fixture.operations.filter((operation) => operation.startsWith("delete-objects:")),
    ).toHaveLength(1);
    expect(fixture.remainingRows("p1")).toEqual([]);
    expect(fixture.objectKeys()).toEqual([]);
  });

  it("completes on an empty profile and treats the missing delta cursor row as success", async () => {
    const fixture = createPurgeFixture([], []);

    const outcome = await purgeStagedStorageForProfile(fixture, "p1");

    expect(outcome).toEqual({ status: "complete" });
    expect(fixture.operations).toEqual(["delete-delta-cursor:p1"]);
  });
});
