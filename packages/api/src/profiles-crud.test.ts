import { DeleteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncProfile } from "@petroglyph/core";

const testState = vi.hoisted(() => ({
  dynamo: {
    send: (command: unknown): Promise<unknown> => {
      void command;
      return Promise.reject(new Error("test client not initialised"));
    },
  },
}));

vi.mock("./db.js", () => ({
  docClient: () => testState.dynamo,
}));

import { createApp } from "./app.js";
import { resetKeyCache } from "./jwt.js";
import { InMemoryDynamo, createSyncProfile, createTestAuth } from "./test-support.js";

const SYNC_PROFILES_TABLE = "petroglyph-sync-profiles-test";
const FILE_RECORDS_TABLE = "petroglyph-file-records-test";

const app = createApp();

function createDynamo(): InMemoryDynamo {
  return new InMemoryDynamo({
    [FILE_RECORDS_TABLE]: { partitionKey: "profileId", sortKey: "fileId" },
    [SYNC_PROFILES_TABLE]: { partitionKey: "userId", sortKey: "profileId" },
  });
}

describe("profiles CRUD handlers", () => {
  let dynamo: InMemoryDynamo;
  let publicKeyPem: string;
  let makeToken: (options?: { userId?: string; username?: string }) => Promise<string>;

  beforeAll(async () => {
    ({ publicKeyPem, makeToken } = await createTestAuth());
  });

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("JWT_PUBLIC_KEY", publicKeyPem);
    vi.stubEnv("SYNC_PROFILES_TABLE", SYNC_PROFILES_TABLE);
    vi.stubEnv("FILE_RECORDS_TABLE", FILE_RECORDS_TABLE);
    dynamo = createDynamo();
    testState.dynamo = dynamo;
    resetKeyCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetKeyCache();
  });

  function seedProfile(
    overrides: Partial<SyncProfile> & { [attribute: string]: unknown } = {},
  ): void {
    dynamo.seed(SYNC_PROFILES_TABLE, {
      ...createSyncProfile({ profileId: "profile-1" }),
      ...overrides,
    });
  }

  function storedProfile(
    profileId = "profile-1",
    userId = "user-42",
  ): { [attribute: string]: unknown } | undefined {
    return dynamo.getRow(SYNC_PROFILES_TABLE, { userId, profileId });
  }

  function storedFileRecords(profileId = "profile-1"): { [attribute: string]: unknown }[] {
    return dynamo.rows(FILE_RECORDS_TABLE).filter((row) => row["profileId"] === profileId);
  }

  async function request(
    method: string,
    path: string,
    body?: unknown,
    userId = "user-42",
  ): Promise<Response> {
    const token = await makeToken({ userId });
    return app.request(path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }

  describe("GET /profiles/:id", () => {
    it("returns the profile when found and owned by the authenticated user", async () => {
      seedProfile();

      const response = await request("GET", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(createSyncProfile({ profileId: "profile-1" }));
    });

    it("returns a purged profile with its deletedAt and purgedAt markers", async () => {
      seedProfile({
        deletedAt: "2024-03-03T00:00:00.000Z",
        purgedAt: "2024-03-03T01:00:00.000Z",
      });

      const response = await request("GET", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        deletedAt: "2024-03-03T00:00:00.000Z",
        purgedAt: "2024-03-03T01:00:00.000Z",
      });
    });

    it("returns 404 when the profile does not exist", async () => {
      const response = await request("GET", "/profiles/profile-1");

      expect(response.status).toBe(404);
    });

    it("returns 404 when the profile belongs to a different user", async () => {
      seedProfile({ userId: "other-user" });

      const response = await request("GET", "/profiles/profile-1");

      expect(response.status).toBe(404);
    });

    it("returns 401 when no auth token is provided", async () => {
      const response = await app.request("/profiles/profile-1");
      expect(response.status).toBe(401);
    });
  });

  describe("PUT /profiles/:id", () => {
    it("merges partial updates, sets updatedAt and stores the merged result", async () => {
      seedProfile({ name: "Old Name" });

      const response = await request("PUT", "/profiles/profile-1", { name: "New Name" });

      expect(response.status).toBe(200);
      const body = (await response.json()) as SyncProfile;
      expect(body.name).toBe("New Name");
      expect(body.sourceFolderPath).toBe("source");
      expect(body.updatedAt).not.toBe("2024-01-01T00:00:00.000Z");
      expect(storedProfile()).toMatchObject({
        name: "New Name",
        sourceFolderPath: "source",
        updatedAt: body.updatedAt,
      });
    });

    it("writes only the attributes the request names and keeps the rest of the row", async () => {
      seedProfile({
        name: "Old Name",
        active: false,
        retainedFlag: true,
        retainedText: "kept across the update",
      });

      const response = await request("PUT", "/profiles/profile-1", { name: "New Name" });

      expect(response.status).toBe(200);
      expect(storedProfile()).toMatchObject({
        name: "New Name",
        sourceFolderPath: "source",
        active: false,
        retainedFlag: true,
        retainedText: "kept across the update",
      });
    });

    it.each(["", "   ", "/", "///", ".", "./"])(
      "rejects the blank or root sourceFolderPath %j with a flat 400",
      async (sourceFolderPath) => {
        seedProfile();

        const response = await request("PUT", "/profiles/profile-1", { sourceFolderPath });

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "A source folder is required" });
        expect(storedProfile()).toMatchObject({ sourceFolderPath: "source" });
      },
    );

    it("stores a leading-slash source folder path without the leading slash", async () => {
      seedProfile({ sourceFolderPath: "onyx/NoteAir5C/Notebooks" });

      const response = await request("PUT", "/profiles/profile-1", {
        sourceFolderPath: "/onyx/Other/Notebooks",
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as SyncProfile;
      expect(body.sourceFolderPath).toBe("onyx/Other/Notebooks");
      expect(storedProfile()).toMatchObject({ sourceFolderPath: "onyx/Other/Notebooks" });
    });

    it("returns 404 when profile not found", async () => {
      const response = await request("PUT", "/profiles/profile-1", { name: "New Name" });

      expect(response.status).toBe(404);
    });

    it("returns 404 when profile belongs to a different user", async () => {
      seedProfile({ userId: "other-user" });

      const response = await request("PUT", "/profiles/profile-1", { name: "New Name" });

      expect(response.status).toBe(404);
    });

    it("returns 400 for invalid body fields", async () => {
      seedProfile();

      const response = await request("PUT", "/profiles/profile-1", {
        pollingIntervalMinutes: -1,
      });

      expect(response.status).toBe(400);
    });

    it("stores active: true on the profile when the request activates it", async () => {
      seedProfile({ active: false });

      const response = await request("PUT", "/profiles/profile-1", { active: true });

      expect(response.status).toBe(200);
      expect(storedProfile()).toMatchObject({ active: true });
      const body = (await response.json()) as SyncProfile & {
        deactivatedProfileIds: string[];
      };
      expect(body.active).toBe(true);
      expect(body.deactivatedProfileIds).toEqual([]);
    });

    it("deactivates the previously active profile in the same request", async () => {
      seedProfile({ profileId: "profile-1", active: false });
      seedProfile({ profileId: "profile-2", active: true });

      const response = await request("PUT", "/profiles/profile-1", { active: true });

      expect(response.status).toBe(200);
      expect(storedProfile("profile-1")).toMatchObject({ active: true });
      expect(storedProfile("profile-2")).toMatchObject({ active: false });
      const body = (await response.json()) as { deactivatedProfileIds: string[] };
      expect(body.deactivatedProfileIds).toEqual(["profile-2"]);
    });

    it("rejects unknown body keys instead of ignoring them", async () => {
      seedProfile({ active: false });

      const response = await request("PUT", "/profiles/profile-1", { actve: true });

      expect(response.status).toBe(400);
      expect(storedProfile()).toMatchObject({ active: false });
    });

    it("rejects a destination, because a profile no longer carries one", async () => {
      seedProfile();

      const response = await request("PUT", "/profiles/profile-1", {
        destinationVaultPath: "archive",
      });

      expect(response.status).toBe(400);
      expect(storedProfile()).not.toHaveProperty("destinationVaultPath");
    });

    it("rejects deactivating the active profile", async () => {
      seedProfile({ active: true });

      const response = await request("PUT", "/profiles/profile-1", { active: false });

      expect(response.status).toBe(409);
      expect(storedProfile()).toMatchObject({ active: true });
    });

    it.each([
      { label: "rename", body: { name: "Renamed" } },
      { label: "deactivation", body: { active: false } },
      { label: "disable", body: { enabled: false } },
      { label: "invalid source folder", body: { sourceFolderPath: "" } },
    ])("answers the flat 410 for a deleted active profile on a $label body", async ({ body }) => {
      seedProfile({ active: true, deletedAt: "2024-03-03T00:00:00.000Z" });

      const response = await request("PUT", "/profiles/profile-1", body);

      expect(response.status).toBe(410);
      expect(await response.json()).toEqual({ error: "This profile has been deleted." });
      expect(storedProfile()).toMatchObject({
        name: "My Profile",
        active: true,
        enabled: true,
        sourceFolderPath: "source",
      });
    });

    it("accepts partial updates with multiple fields", async () => {
      seedProfile();

      const response = await request("PUT", "/profiles/profile-1", {
        enabled: false,
        pollingIntervalMinutes: 10,
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as SyncProfile;
      expect(body.enabled).toBe(false);
      expect(body.pollingIntervalMinutes).toBe(10);
      expect(storedProfile()).toMatchObject({ enabled: false, pollingIntervalMinutes: 10 });
    });

    it("answers 410 when the write's condition finds the profile deleted", async () => {
      seedProfile({ name: "Before" });
      // The row can be deleted between the read and the write, so the condition
      // is the guard that holds, and its failure is the client's 410.
      let raced = false;
      dynamo.intercept((command) => {
        if (
          !raced &&
          command instanceof UpdateCommand &&
          command.input.TableName === SYNC_PROFILES_TABLE
        ) {
          raced = true;
          dynamo.updateRow(
            SYNC_PROFILES_TABLE,
            { userId: "user-42", profileId: "profile-1" },
            { deletedAt: "2024-03-03T00:00:00.000Z" },
          );
        }
      });

      const response = await request("PUT", "/profiles/profile-1", { name: "Renamed" });

      expect(response.status).toBe(410);
      expect(storedProfile()).toMatchObject({
        name: "Before",
        deletedAt: "2024-03-03T00:00:00.000Z",
      });
    });
  });

  describe("DELETE /profiles/:id", () => {
    it("answers 200 for an already deleted profile and leaves another active profile alone", async () => {
      seedProfile({
        profileId: "profile-1",
        deletedAt: "2024-03-03T00:00:00.000Z",
        active: true,
      });
      seedProfile({ profileId: "profile-2", active: true });

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(storedProfile("profile-1")).toMatchObject({
        deletedAt: "2024-03-03T00:00:00.000Z",
      });
      expect(storedProfile("profile-2")).toMatchObject({
        active: true,
        updatedAt: "2024-01-01T00:00:00.000Z",
      });
    });

    it("answers 404 when the row is gone by the time the write runs", async () => {
      seedProfile();
      let raced = false;
      dynamo.intercept((command) => {
        if (
          !raced &&
          command instanceof UpdateCommand &&
          command.input.TableName === SYNC_PROFILES_TABLE
        ) {
          raced = true;
          dynamo.deleteRow(SYNC_PROFILES_TABLE, {
            userId: "user-42",
            profileId: "profile-1",
          });
        }
      });

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(404);
      expect(storedProfile()).toBeUndefined();
    });

    it("returns 404 when profile not found", async () => {
      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(404);
    });

    it("returns 404 when profile belongs to a different user", async () => {
      seedProfile({ userId: "other-user" });

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(404);
      expect(storedProfile("profile-1", "other-user")).toMatchObject({
        userId: "other-user",
      });
    });

    it("promotes the most-recently-created other profile to active when deleted profile was active", async () => {
      seedProfile({ profileId: "profile-1", active: true });
      seedProfile({
        profileId: "profile-2",
        createdAt: "2023-01-01T00:00:00.000Z",
        active: false,
      });
      seedProfile({
        profileId: "profile-3",
        createdAt: "2024-06-01T00:00:00.000Z",
        active: false,
      });

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(storedProfile("profile-1")).toHaveProperty("deletedAt");
      expect(storedProfile("profile-3")).toMatchObject({ active: true });
      expect(storedProfile("profile-2")).toMatchObject({ active: false });
    });

    it("does not promote any profile when no other profiles exist", async () => {
      seedProfile({ active: true });

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(storedProfile()).toHaveProperty("deletedAt");
    });

    it("does not promote any profile when deleted profile was not active", async () => {
      seedProfile({ active: false });
      seedProfile({ profileId: "profile-2", active: true });

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(storedProfile("profile-2")).toMatchObject({
        active: true,
        updatedAt: "2024-01-01T00:00:00.000Z",
      });
    });

    it("deletes file_records for the profile", async () => {
      seedProfile();
      dynamo.seed(FILE_RECORDS_TABLE, { profileId: "profile-1", fileId: "file-a" });
      dynamo.seed(FILE_RECORDS_TABLE, { profileId: "profile-1", fileId: "file-b" });
      dynamo.seed(FILE_RECORDS_TABLE, { profileId: "profile-2", fileId: "file-kept" });

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(storedFileRecords("profile-1")).toEqual([]);
      expect(storedFileRecords("profile-2")).toEqual([
        { profileId: "profile-2", fileId: "file-kept" },
      ]);
    });

    it("completes legacy record cleanup on a retry after the delete write fails", async () => {
      seedProfile({ profileId: "profile-1", active: true });
      seedProfile({
        profileId: "profile-2",
        active: false,
        createdAt: "2024-06-01T00:00:00.000Z",
      });
      dynamo.seed(FILE_RECORDS_TABLE, { profileId: "profile-1", fileId: "file-a" });
      let failed = false;
      dynamo.intercept((command) => {
        if (
          !failed &&
          command instanceof DeleteCommand &&
          command.input.TableName === FILE_RECORDS_TABLE
        ) {
          failed = true;
          throw new Error("DeleteItem failed");
        }
      });

      const failedResponse = await request("DELETE", "/profiles/profile-1");
      const retriedResponse = await request("DELETE", "/profiles/profile-1");

      expect(failedResponse.status).toBe(500);
      expect(retriedResponse.status).toBe(200);
      expect(storedProfile("profile-1")).toHaveProperty("deletedAt");
      expect(storedFileRecords("profile-1")).toEqual([]);
      expect(storedProfile("profile-2")).toMatchObject({ active: true });
    });

    it("completes active-profile promotion on a retry after the promotion write fails", async () => {
      seedProfile({ profileId: "profile-1", active: true });
      seedProfile({
        profileId: "profile-2",
        active: false,
        createdAt: "2024-06-01T00:00:00.000Z",
      });
      let failed = false;
      dynamo.intercept((command) => {
        if (
          !failed &&
          command instanceof UpdateCommand &&
          command.input.TableName === SYNC_PROFILES_TABLE &&
          command.input.Key?.["profileId"] === "profile-2"
        ) {
          failed = true;
          throw new Error("UpdateItem failed");
        }
      });

      const failedResponse = await request("DELETE", "/profiles/profile-1");
      const retriedResponse = await request("DELETE", "/profiles/profile-1");

      expect(failedResponse.status).toBe(500);
      expect(retriedResponse.status).toBe(200);
      expect(storedProfile("profile-1")).toHaveProperty("deletedAt");
      expect(storedProfile("profile-2")).toMatchObject({ active: true });
    });
  });
});
