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

const app = createApp();
const PROFILE_TABLE = "test-sync-profiles";

function createDynamo(): InMemoryDynamo {
  return new InMemoryDynamo({
    [PROFILE_TABLE]: { partitionKey: "userId", sortKey: "profileId" },
  });
}

describe("/profiles", () => {
  let dynamo: InMemoryDynamo;
  let publicKeyPem: string;
  let makeToken: (options?: { userId?: string; username?: string }) => Promise<string>;

  beforeAll(async () => {
    ({ publicKeyPem, makeToken } = await createTestAuth());
  });

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("JWT_PUBLIC_KEY", publicKeyPem);
    vi.stubEnv("SYNC_PROFILES_TABLE", PROFILE_TABLE);
    dynamo = createDynamo();
    testState.dynamo = dynamo;
    resetKeyCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    resetKeyCache();
  });

  const existingProfile: SyncProfile = createSyncProfile({
    profileId: "existing-profile-id",
    userId: "user-42",
    name: "My Profile",
    sourceFolderPath: "source",
    active: true,
  });

  function seedProfile(overrides: Partial<SyncProfile> = {}): SyncProfile {
    const profile = createSyncProfile(overrides);
    dynamo.seed(PROFILE_TABLE, { ...profile });
    return profile;
  }

  function storedProfile(
    profileId: string,
    userId = "user-42",
  ): { [key: string]: unknown } | undefined {
    return dynamo.getRow(PROFILE_TABLE, { userId, profileId });
  }

  describe("GET /profiles", () => {
    it("returns 401 when not authenticated", async () => {
      const res = await app.request("/profiles");
      expect(res.status).toBe(401);
    });

    it("returns empty array when user has no profiles", async () => {
      const token = await makeToken({ userId: "user-42" });

      const res = await app.request("/profiles", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
    });

    it("returns only profiles for the authenticated user", async () => {
      seedProfile(existingProfile);
      seedProfile({ profileId: "other-user-profile", userId: "user-99" });
      const token = await makeToken({ userId: "user-42" });

      const res = await app.request("/profiles", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([existingProfile]);
    });

    it("keeps a deleted profile out of the list", async () => {
      seedProfile({ profileId: "live-profile" });
      seedProfile({
        profileId: "deleted-profile",
        deletedAt: "2024-03-03T00:00:00.000Z",
      });
      const token = await makeToken({ userId: "user-42" });

      const res = await app.request("/profiles", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as SyncProfile[];
      expect(body.map((profile) => profile.profileId)).toEqual(["live-profile"]);
    });
  });

  describe("POST /profiles", () => {
    it("returns 401 when not authenticated", async () => {
      const res = await app.request("/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Test",
          sourceFolderPath: "/src",
        }),
      });
      expect(res.status).toBe(401);
    });

    it("returns 400 for missing required fields", async () => {
      const token = await makeToken();

      const res = await app.request("/profiles", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Test" }),
      });

      expect(res.status).toBe(400);
    });

    it("returns 400 for invalid body (not JSON)", async () => {
      const token = await makeToken();

      const res = await app.request("/profiles", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: "not-json",
      });

      expect(res.status).toBe(400);
    });

    it("creates and stores a profile with a generated UUID and correct defaults", async () => {
      const token = await makeToken({ userId: "user-42" });

      const res = await app.request("/profiles", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "My Profile",
          sourceFolderPath: "source",
        }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as SyncProfile;
      expect(body.profileId).toMatch(/^[0-9a-f-]{36}$/);
      expect(body.userId).toBe("user-42");
      expect(body.name).toBe("My Profile");
      expect(body.sourceFolderPath).toBe("source");
      expect(body.pollingIntervalMinutes).toBe(5);
      expect(body.enabled).toBe(true);
      expect(body.active).toBe(true);
      expect(body.createdAt).toBeDefined();
      expect(body.updatedAt).toBeDefined();
      expect(storedProfile(body.profileId)).toMatchObject({
        profileId: body.profileId,
        userId: "user-42",
        name: "My Profile",
        sourceFolderPath: "source",
        pollingIntervalMinutes: 5,
        enabled: true,
        active: true,
        initialSyncEnabled: true,
      });
    });

    it.each(["", "   ", "/", "///", ".", "./"])(
      "rejects the blank or root sourceFolderPath %j with a flat 400",
      async (sourceFolderPath) => {
        const token = await makeToken({ userId: "user-42" });

        const res = await app.request("/profiles", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            name: "My Profile",
            sourceFolderPath,
          }),
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "A source folder is required" });
        expect(dynamo.rows(PROFILE_TABLE)).toEqual([]);
      },
    );

    it("stores no destination, even when the request names one", async () => {
      const token = await makeToken({ userId: "user-42" });

      const res = await app.request("/profiles", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "My Profile",
          sourceFolderPath: "source",
          destinationVaultPath: "vault",
        }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as SyncProfile;
      expect(body).not.toHaveProperty("destinationVaultPath");
      expect(storedProfile(body.profileId)).not.toHaveProperty("destinationVaultPath");
    });

    it("stores a leading-slash source folder path without the leading slash", async () => {
      const token = await makeToken({ userId: "user-42" });

      const res = await app.request("/profiles", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "My Profile",
          sourceFolderPath: "/onyx/NoteAir5C/Notebooks",
        }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as SyncProfile;
      expect(body.sourceFolderPath).toBe("onyx/NoteAir5C/Notebooks");
      expect(storedProfile(body.profileId)).toMatchObject({
        sourceFolderPath: "onyx/NoteAir5C/Notebooks",
      });
    });

    it("sets active: true when this is the first profile for the user", async () => {
      const token = await makeToken({ userId: "user-42" });

      const res = await app.request("/profiles", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "First Profile",
          sourceFolderPath: "/source",
        }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as SyncProfile;
      expect(body.active).toBe(true);
      expect(storedProfile(body.profileId)).toMatchObject({ active: true });
    });

    it("sets active: false when other profiles already exist", async () => {
      seedProfile(existingProfile);
      const token = await makeToken({ userId: "user-42" });

      const res = await app.request("/profiles", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "Second Profile",
          sourceFolderPath: "/source2",
        }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as SyncProfile;
      expect(body.active).toBe(false);
      expect(storedProfile(body.profileId)).toMatchObject({ active: false });
    });

    it("respects optional pollingIntervalMinutes and enabled fields", async () => {
      const token = await makeToken({ userId: "user-42" });

      const res = await app.request("/profiles", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "Custom Profile",
          sourceFolderPath: "/source",
          pollingIntervalMinutes: 10,
          enabled: false,
        }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as SyncProfile;
      expect(body.pollingIntervalMinutes).toBe(10);
      expect(body.enabled).toBe(false);
      expect(storedProfile(body.profileId)).toMatchObject({
        pollingIntervalMinutes: 10,
        enabled: false,
      });
    });
  });
});
