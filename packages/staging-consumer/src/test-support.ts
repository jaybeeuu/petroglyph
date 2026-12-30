import type { SQSRecord } from "aws-lambda";
import type {
  StagedChange,
  StagedChangeInput,
  StagedChangeLog,
  StagedIndexStore,
  StagedObjectStore,
  StagedRecord,
} from "@petroglyph/staging-contracts";

export interface InMemoryIndexStore extends StagedIndexStore {
  records: StagedRecord[];
}

/**
 * In-memory index store — unit fixture matching the interface contract.
 * `failOnItemId` lets a test simulate an apply that throws for one message
 * while the rest of the batch succeeds.
 */
export function createInMemoryIndexStore(
  options: { failOnItemId?: string } = {},
): InMemoryIndexStore {
  const records: StagedRecord[] = [];
  return {
    records,
    upsert(record) {
      if (record.itemId === options.failOnItemId) {
        return Promise.reject(new Error("index unavailable"));
      }
      const existing = records.findIndex(
        (candidate) =>
          candidate.profileId === record.profileId && candidate.itemId === record.itemId,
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
        records.find((record) => record.profileId === profileId && record.itemId === itemId) ??
          null,
      );
    },
    remove(profileId, itemId) {
      const index = records.findIndex(
        (record) => record.profileId === profileId && record.itemId === itemId,
      );
      if (index >= 0) records.splice(index, 1);
      return Promise.resolve();
    },
    removeMany(profileId, itemIds) {
      for (const itemId of itemIds) {
        const index = records.findIndex(
          (record) => record.profileId === profileId && record.itemId === itemId,
        );
        if (index >= 0) records.splice(index, 1);
      }
      return Promise.resolve();
    },
    listUnderPath(profileId, path) {
      return Promise.resolve(
        records.filter(
          (record) =>
            record.profileId === profileId &&
            (record.relativePath === path || record.relativePath.startsWith(`${path}/`)),
        ),
      );
    },
    listByProfile(profileId, listOptions = {}) {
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
        (record) =>
          record.profileId === profileId &&
          (record.relativePath === path || record.relativePath.startsWith(`${path}/`)),
      );
      for (const record of doomed) {
        const index = records.indexOf(record);
        if (index >= 0) records.splice(index, 1);
      }
      return Promise.resolve();
    },
  };
}

export interface InMemoryChangeLog extends StagedChangeLog {
  changes: StagedChange[];
}

/** In-memory change log honouring its contract: one row per change id. */
export function createInMemoryChangeLog(): InMemoryChangeLog {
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
    read(options) {
      return Promise.resolve(
        changes
          .filter((change) => change.profileId === options.profileId)
          .sort((left, right) => left.seq - right.seq),
      );
    },
  };
}

export function createObjectStoreSpy(): {
  objectStore: StagedObjectStore;
  deletedKeys: string[];
} {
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

export function createSqsRecord(body: string, messageId: string): SQSRecord {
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
    eventSourceARN: "arn:aws:sqs:eu-west-2:123456789012:petroglyph-staged-events-test.fifo",
    awsRegion: "eu-west-2",
  };
}
