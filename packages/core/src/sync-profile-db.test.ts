import { describe, expect, it } from "vitest";
import { GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  getProfile,
  listProfiles,
  markProfilePurged,
  putProfile,
  softDeleteProfile,
  updateProfile,
  type ProfileDocumentClient,
} from "./sync-profile-db.js";
import type { SyncProfile } from "./sync-profile.js";

const TABLE_NAME = "test-sync-profiles";

/** The one conditional-failure error shape DynamoDB returns. */
function createConditionalCheckFailure(): Error {
  return Object.assign(new Error("The conditional request failed"), {
    name: "ConditionalCheckFailedException",
  });
}

function createProfile(overrides: Partial<SyncProfile> = {}): SyncProfile {
  return {
    profileId: "prof-1",
    userId: "user-1",
    name: "My Profile",
    sourceFolderPath: "source",
    pollingIntervalMinutes: 5,
    enabled: true,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

type StoredRow = { [attribute: string]: unknown };

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * A small DynamoDB document-client double for the profile table. It evaluates
 * the condition and update expressions the real adapter sends, so a test
 * proves the stored outcome instead of echoing an expression string.
 */
class InMemoryProfileTable implements ProfileDocumentClient {
  readonly #rows = new Map<string, StoredRow>();
  #nextFailure: Error | undefined;
  #queryPageSize: number | undefined;
  queryCalls = 0;

  seed(...profiles: StoredRow[]): void {
    for (const profile of profiles) {
      const userId = stringValue(profile["userId"]);
      const profileId = stringValue(profile["profileId"]);
      this.#rows.set(this.#key(userId, profileId), { ...profile });
    }
  }

  row(userId: string, profileId: string): StoredRow | undefined {
    const found = this.#rows.get(this.#key(userId, profileId));
    return found === undefined ? undefined : { ...found };
  }

  failNext(error: Error): void {
    this.#nextFailure = error;
  }

  pageQueriesBy(size: number): void {
    this.#queryPageSize = size;
  }

  send(command: GetCommand | PutCommand | QueryCommand | UpdateCommand): Promise<{
    Item?: { [key: string]: unknown };
    Items?: { [key: string]: unknown }[];
    LastEvaluatedKey?: { [key: string]: unknown };
  }> {
    const failure = this.#nextFailure;
    if (failure !== undefined) {
      this.#nextFailure = undefined;
      return Promise.reject(failure);
    }

    if (command instanceof GetCommand) {
      const key = command.input.Key;
      const row = this.#rows.get(
        this.#key(stringValue(key?.["userId"]), stringValue(key?.["profileId"])),
      );
      return Promise.resolve(row === undefined ? {} : { Item: { ...row } });
    }

    if (command instanceof PutCommand) {
      const item = command.input.Item;
      if (item === undefined) {
        return Promise.reject(new Error("PutCommand carried no Item"));
      }
      this.seed({ ...item });
      return Promise.resolve({});
    }

    if (command instanceof QueryCommand) {
      this.queryCalls += 1;
      const input = command.input;
      const keyMatch = /(\w+)\s*=\s*(:\w+)/.exec(input.KeyConditionExpression ?? "");
      if (keyMatch === null) {
        return Promise.reject(
          new Error(`unexpected key condition ${String(input.KeyConditionExpression)}`),
        );
      }
      const keyAttribute = keyMatch[1] ?? "";
      const keyPlaceholder = keyMatch[2] ?? "";
      const keyValue: unknown = input.ExpressionAttributeValues?.[keyPlaceholder];
      const matching = [...this.#rows.values()]
        .filter((row) => row[keyAttribute] === keyValue)
        .filter((row) => this.#filterHolds(input.FilterExpression, row))
        .sort((left, right) =>
          stringValue(left["profileId"]).localeCompare(stringValue(right["profileId"])),
        );

      const startValue: unknown = input.ExclusiveStartKey?.["profileId"];
      const remaining =
        typeof startValue !== "string"
          ? matching
          : matching.filter((row) => stringValue(row["profileId"]) > startValue);
      const pageSize = this.#queryPageSize;
      if (pageSize === undefined) {
        return Promise.resolve({ Items: remaining.map((row) => ({ ...row })) });
      }
      const page = remaining.slice(0, pageSize);
      const last = page.at(-1);
      const hasMore = remaining.length > page.length;
      return Promise.resolve({
        Items: page.map((row) => ({ ...row })),
        ...(hasMore && last !== undefined
          ? { LastEvaluatedKey: { userId: last["userId"], profileId: last["profileId"] } }
          : {}),
      });
    }

    // UpdateCommand
    const key = command.input.Key;
    const userId = stringValue(key?.["userId"]);
    const profileId = stringValue(key?.["profileId"]);
    const storageKey = this.#key(userId, profileId);
    const existing = this.#rows.get(storageKey);
    if (!this.#conditionHolds(command.input.ConditionExpression, existing)) {
      return Promise.reject(createConditionalCheckFailure());
    }
    if (existing === undefined) {
      return Promise.reject(
        new Error("an update without a stored row should have failed its condition"),
      );
    }
    this.#applyUpdate(existing, command);
    return Promise.resolve({});
  }

  #key(userId: string, profileId: string): string {
    return `${userId}\u0000${profileId}`;
  }

  #conditionHolds(expression: string | undefined, row: StoredRow | undefined): boolean {
    if (expression === undefined) {
      return true;
    }
    for (const match of expression.matchAll(
      /(attribute_exists|attribute_not_exists)\(([^)]+)\)/g,
    )) {
      const predicate = match[1];
      const attribute = match[2] ?? "";
      const present = row !== undefined && row[attribute] !== undefined;
      if (predicate === "attribute_exists" && !present) return false;
      if (predicate === "attribute_not_exists" && present) return false;
    }
    return true;
  }

  #filterHolds(expression: string | undefined, row: StoredRow): boolean {
    return this.#conditionHolds(expression, row);
  }

  #applyUpdate(row: StoredRow, command: UpdateCommand): void {
    const expression = command.input.UpdateExpression ?? "";
    const names = command.input.ExpressionAttributeNames ?? {};
    const values = command.input.ExpressionAttributeValues ?? {};
    const resolveName = (placeholder: string): string => names[placeholder] ?? placeholder;

    const setMatch = /SET\s+(.+?)(?=\s+REMOVE\b|$)/.exec(expression);
    if (setMatch !== null) {
      for (const assignment of (setMatch[1] ?? "").split(",")) {
        const [namePart, valuePart] = assignment.split("=").map((part) => part.trim());
        if (namePart === undefined || valuePart === undefined) {
          throw new Error(`unexpected SET assignment ${assignment}`);
        }
        row[resolveName(namePart)] = values[valuePart];
      }
    }

    const removeMatch = /REMOVE\s+(.+?)(?=\s+SET\b|$)/.exec(expression);
    if (removeMatch !== null) {
      for (const namePart of (removeMatch[1] ?? "").split(",")) {
        Reflect.deleteProperty(row, resolveName(namePart.trim()));
      }
    }
  }
}

describe("getProfile", () => {
  it("returns the stored profile and null for a missing row", async () => {
    const table = new InMemoryProfileTable();
    const profile = createProfile();
    table.seed(profile);

    await expect(getProfile(table, TABLE_NAME, "user-1", "prof-1")).resolves.toEqual(profile);
    await expect(getProfile(table, TABLE_NAME, "user-1", "missing")).resolves.toBeNull();
  });

  it("tolerates a legacy row carrying active and initialSyncEnabled and drops them", async () => {
    const table = new InMemoryProfileTable();
    const profile = createProfile();
    table.seed({ ...profile, active: true, initialSyncEnabled: true });

    await expect(getProfile(table, TABLE_NAME, "user-1", "prof-1")).resolves.toEqual(profile);
  });

  it("keeps the purge completion marker a purge wrote on a deleted profile", async () => {
    const table = new InMemoryProfileTable();
    table.seed({
      ...createProfile(),
      deletedAt: "2024-03-03T00:00:00.000Z",
      purgedAt: "2024-03-03T01:00:00.000Z",
    });

    await expect(getProfile(table, TABLE_NAME, "user-1", "prof-1")).resolves.toMatchObject({
      deletedAt: "2024-03-03T00:00:00.000Z",
      purgedAt: "2024-03-03T01:00:00.000Z",
    });
  });
});

describe("listProfiles", () => {
  it("returns only live profiles for the user", async () => {
    const table = new InMemoryProfileTable();
    const live = createProfile({ profileId: "prof-live" });
    const deleted = createProfile({
      profileId: "prof-deleted",
      deletedAt: "2024-03-03T00:00:00.000Z",
    });
    const otherUser = createProfile({ userId: "user-2", profileId: "prof-other" });
    table.seed(live, deleted, otherUser);

    await expect(listProfiles(table, TABLE_NAME, "user-1")).resolves.toEqual([live]);
  });

  it("returns a user's deleted profiles when the caller asks to include them", async () => {
    const table = new InMemoryProfileTable();
    const live = createProfile({ profileId: "prof-a" });
    const deleted = createProfile({
      profileId: "prof-b",
      deletedAt: "2024-03-03T00:00:00.000Z",
    });
    table.seed(live, deleted);

    await expect(
      listProfiles(table, TABLE_NAME, "user-1", { includeDeleted: true }),
    ).resolves.toEqual([live, deleted]);
  });

  it("returns an empty list when the user has no profiles", async () => {
    const table = new InMemoryProfileTable();

    await expect(listProfiles(table, TABLE_NAME, "user-1")).resolves.toEqual([]);
  });

  it("follows the query across pages until the result is exhausted", async () => {
    const table = new InMemoryProfileTable();
    const first = createProfile({ profileId: "prof-a" });
    const second = createProfile({ profileId: "prof-b" });
    table.seed(first, second);
    table.pageQueriesBy(1);

    await expect(listProfiles(table, TABLE_NAME, "user-1")).resolves.toEqual([first, second]);
    expect(table.queryCalls).toBe(2);
  });
});

describe("putProfile", () => {
  it("stores the whole profile and replaces an existing row", async () => {
    const table = new InMemoryProfileTable();
    const original = createProfile();
    const replacement = createProfile({ name: "Replaced" });
    table.seed(original);

    await putProfile(table, TABLE_NAME, replacement);

    await expect(getProfile(table, TABLE_NAME, "user-1", "prof-1")).resolves.toEqual(replacement);
  });
});

describe("updateProfile", () => {
  it("updates only the named attributes and leaves every other stored attribute alone", async () => {
    const table = new InMemoryProfileTable();
    table.seed({ ...createProfile(), retainedFlag: true, retainedText: "kept" });

    await updateProfile(table, TABLE_NAME, "user-1", "prof-1", {
      name: "Renamed",
      updatedAt: "2024-02-02T00:00:00.000Z",
    });

    expect(table.row("user-1", "prof-1")).toMatchObject({
      name: "Renamed",
      updatedAt: "2024-02-02T00:00:00.000Z",
      retainedFlag: true,
      retainedText: "kept",
    });
  });

  it("clears an attribute mapped to null", async () => {
    const table = new InMemoryProfileTable();
    table.seed(createProfile());

    await updateProfile(table, TABLE_NAME, "user-1", "prof-1", { enabled: null });

    expect(table.row("user-1", "prof-1")).not.toHaveProperty("enabled");
  });

  it("rejects an update on a missing row instead of creating a partial row", async () => {
    const table = new InMemoryProfileTable();

    await expect(
      updateProfile(table, TABLE_NAME, "user-1", "missing", { name: "Renamed" }),
    ).rejects.toMatchObject({ name: "ConditionalCheckFailedException" });
    expect(table.row("user-1", "missing")).toBeUndefined();
  });

  it("rejects an update on a deleted row and leaves it unchanged", async () => {
    const table = new InMemoryProfileTable();
    const deleted = {
      ...createProfile(),
      deletedAt: "2024-03-03T00:00:00.000Z",
    };
    table.seed(deleted);

    await expect(
      updateProfile(table, TABLE_NAME, "user-1", "prof-1", { name: "Renamed" }),
    ).rejects.toMatchObject({ name: "ConditionalCheckFailedException" });
    expect(table.row("user-1", "prof-1")).toEqual(deleted);
  });

  it("writes nothing when no attribute is named", async () => {
    const table = new InMemoryProfileTable();
    table.seed(createProfile());

    await updateProfile(table, TABLE_NAME, "user-1", "prof-1", {});

    await expect(
      updateProfile(table, TABLE_NAME, "user-1", "missing", {}),
    ).resolves.toBeUndefined();
    expect(table.row("user-1", "missing")).toBeUndefined();
  });
});

describe("softDeleteProfile", () => {
  const DELETED_AT = "2024-03-03T00:00:00.000Z";

  it("sets deletedAt on a live profile and reports the row deleted", async () => {
    const table = new InMemoryProfileTable();
    table.seed(createProfile());

    await expect(
      softDeleteProfile(table, TABLE_NAME, "user-1", "prof-1", DELETED_AT),
    ).resolves.toBe("deleted");
    expect(table.row("user-1", "prof-1")).toHaveProperty("deletedAt", DELETED_AT);
  });

  it("reports a profile deleted by an earlier call and keeps the first deletedAt", async () => {
    const table = new InMemoryProfileTable();
    table.seed({ ...createProfile(), deletedAt: DELETED_AT });

    await expect(
      softDeleteProfile(table, TABLE_NAME, "user-1", "prof-1", "2024-04-04T00:00:00.000Z"),
    ).resolves.toBe("already-deleted");
    expect(table.row("user-1", "prof-1")).toHaveProperty("deletedAt", DELETED_AT);
  });

  it("reports a profile that is not there as missing", async () => {
    const table = new InMemoryProfileTable();

    await expect(
      softDeleteProfile(table, TABLE_NAME, "user-1", "prof-1", DELETED_AT),
    ).resolves.toBe("missing");
  });

  it("rethrows a failure that is not the condition", async () => {
    const table = new InMemoryProfileTable();
    table.seed(createProfile());
    table.failNext(new Error("throughput exceeded"));

    await expect(
      softDeleteProfile(table, TABLE_NAME, "user-1", "prof-1", DELETED_AT),
    ).rejects.toThrow("throughput exceeded");
  });
});

describe("markProfilePurged", () => {
  const DELETED_AT = "2024-03-03T00:00:00.000Z";
  const PURGED_AT = "2024-03-03T01:00:00.000Z";

  it("sets purgedAt on a deleted profile that is not purged yet", async () => {
    const table = new InMemoryProfileTable();
    table.seed({ ...createProfile(), deletedAt: DELETED_AT });

    await expect(markProfilePurged(table, TABLE_NAME, "user-1", "prof-1", PURGED_AT)).resolves.toBe(
      "purged",
    );
    expect(table.row("user-1", "prof-1")).toMatchObject({
      deletedAt: DELETED_AT,
      purgedAt: PURGED_AT,
    });
  });

  it("is a no-op on a second purge once purgedAt is set, keeping the first timestamp", async () => {
    const table = new InMemoryProfileTable();
    table.seed({ ...createProfile(), deletedAt: DELETED_AT });

    const first = await markProfilePurged(table, TABLE_NAME, "user-1", "prof-1", PURGED_AT);
    const second = await markProfilePurged(
      table,
      TABLE_NAME,
      "user-1",
      "prof-1",
      "2024-03-03T02:00:00.000Z",
    );

    expect(first).toBe("purged");
    expect(second).toBe("already-purged");
    expect(table.row("user-1", "prof-1")).toHaveProperty("purgedAt", PURGED_AT);
  });

  it("reports a live profile as not-deleted without writing purgedAt", async () => {
    const table = new InMemoryProfileTable();
    table.seed(createProfile());

    await expect(markProfilePurged(table, TABLE_NAME, "user-1", "prof-1", PURGED_AT)).resolves.toBe(
      "not-deleted",
    );
    expect(table.row("user-1", "prof-1")).not.toHaveProperty("purgedAt");
  });

  it("reports a missing profile as missing", async () => {
    const table = new InMemoryProfileTable();

    await expect(markProfilePurged(table, TABLE_NAME, "user-1", "prof-1", PURGED_AT)).resolves.toBe(
      "missing",
    );
  });

  it("rethrows a failure that is not the condition", async () => {
    const table = new InMemoryProfileTable();
    table.seed({ ...createProfile(), deletedAt: DELETED_AT });
    table.failNext(new Error("throughput exceeded"));

    await expect(
      markProfilePurged(table, TABLE_NAME, "user-1", "prof-1", PURGED_AT),
    ).rejects.toThrow("throughput exceeded");
  });
});
