import { DeleteCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncProfile } from "@petroglyph/core";

const mockGetProfile = vi.hoisted(() => vi.fn());
const mockListProfiles = vi.hoisted(() => vi.fn());
const mockPutProfile = vi.hoisted(() => vi.fn());
const mockUpdateProfile = vi.hoisted(() => vi.fn());
const mockSoftDeleteProfile = vi.hoisted(() => vi.fn());
const mockDbSend = vi.hoisted(() => vi.fn());

vi.mock("@petroglyph/core", async (importOriginal) => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  const actual = await importOriginal<typeof import("@petroglyph/core")>();
  return {
    ...actual,
    getProfile: mockGetProfile,
    listProfiles: mockListProfiles,
    putProfile: mockPutProfile,
    updateProfile: mockUpdateProfile,
    softDeleteProfile: mockSoftDeleteProfile,
  };
});

vi.mock("./db.js", () => ({
  docClient: () => ({ send: mockDbSend }),
}));

import { createApp } from "./app.js";
import { resetKeyCache } from "./jwt.js";

const app = createApp();

function makeProfile(overrides: Partial<SyncProfile> = {}): SyncProfile {
  return {
    profileId: "profile-1",
    userId: "user-42",
    name: "My Profile",
    sourceFolderPath: "/source",
    pollingIntervalMinutes: 5,
    enabled: true,
    active: false,
    initialSyncEnabled: true,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/** The writes the handler made: the profile each one targeted and the attributes it named. */
function profileWrites(): { profileId: string; attributes: string[] }[] {
  return mockUpdateProfile.mock.calls.map((call) => ({
    profileId: call[3] as string,
    attributes: Object.keys(call[4] as { [attribute: string]: unknown }),
  }));
}

describe("profiles CRUD handlers", () => {
  let privateKey: CryptoKey;
  let publicKeyPem: string;

  beforeAll(async () => {
    const keyPair = await generateKeyPair("RS256");
    privateKey = keyPair.privateKey as CryptoKey;
    publicKeyPem = await exportSPKI(keyPair.publicKey);
  });

  beforeEach(() => {
    vi.stubEnv("JWT_PUBLIC_KEY", publicKeyPem);
    vi.stubEnv("SYNC_PROFILES_TABLE", "petroglyph-sync-profiles-test");
    vi.stubEnv("FILE_RECORDS_TABLE", "petroglyph-file-records-test");
    mockGetProfile.mockReset();
    mockListProfiles.mockReset();
    mockPutProfile.mockReset();
    mockUpdateProfile.mockReset();
    mockSoftDeleteProfile.mockReset();
    mockDbSend.mockReset();
    resetKeyCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetKeyCache();
  });

  async function makeToken(userId = "user-42", username = "octocat"): Promise<string> {
    return new SignJWT({ username })
      .setProtectedHeader({ alg: "RS256" })
      .setSubject(userId)
      .setIssuer("petroglyph-api")
      .setAudience("petroglyph-plugin")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);
  }

  async function request(
    method: string,
    path: string,
    body?: unknown,
    userId = "user-42",
  ): Promise<Response> {
    const token = await makeToken(userId);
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
      const profile = makeProfile();
      mockGetProfile.mockResolvedValue(profile);

      const response = await request("GET", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(profile);
    });

    it("returns a purged profile with its deletedAt and purgedAt markers", async () => {
      const profile = makeProfile({
        deletedAt: "2024-03-03T00:00:00.000Z",
        purgedAt: "2024-03-03T01:00:00.000Z",
      });
      mockGetProfile.mockResolvedValue(profile);

      const response = await request("GET", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(profile);
    });

    it("returns 404 when the profile does not exist", async () => {
      mockGetProfile.mockResolvedValue(null);

      const response = await request("GET", "/profiles/profile-1");

      expect(response.status).toBe(404);
    });

    it("returns 404 when the profile belongs to a different user", async () => {
      const profile = makeProfile({ userId: "other-user" });
      mockGetProfile.mockResolvedValue(profile);

      const response = await request("GET", "/profiles/profile-1");

      expect(response.status).toBe(404);
    });

    it("returns 401 when no auth token is provided", async () => {
      const response = await app.request("/profiles/profile-1");
      expect(response.status).toBe(401);
    });
  });

  describe("PUT /profiles/:id", () => {
    it("merges partial updates and sets updatedAt", async () => {
      const existing = makeProfile({ name: "Old Name" });
      mockGetProfile.mockResolvedValue(existing);
      mockUpdateProfile.mockResolvedValue(undefined);

      const response = await request("PUT", "/profiles/profile-1", { name: "New Name" });

      expect(response.status).toBe(200);
      const body = (await response.json()) as SyncProfile;
      expect(body.name).toBe("New Name");
      expect(body.sourceFolderPath).toBe(existing.sourceFolderPath);
      expect(body.updatedAt).not.toBe(existing.updatedAt);
      expect(mockUpdateProfile).toHaveBeenCalledOnce();
    });

    it("writes only the attributes the request names", async () => {
      const existing = makeProfile({ name: "Old Name", active: false });
      mockGetProfile.mockResolvedValue(existing);
      mockUpdateProfile.mockResolvedValue(undefined);

      const response = await request("PUT", "/profiles/profile-1", { name: "New Name" });

      expect(response.status).toBe(200);
      expect(mockUpdateProfile).toHaveBeenCalledWith(
        expect.anything(),
        "petroglyph-sync-profiles-test",
        "user-42",
        "profile-1",
        expect.anything(),
      );
      expect(profileWrites()).toEqual([
        { profileId: "profile-1", attributes: ["name", "updatedAt"] },
      ]);
      const writtenName = mockUpdateProfile.mock.calls[0]?.[4] as { name?: string };
      expect(writtenName.name).toBe("New Name");
    });

    it.each(["", "   ", "/", "///", ".", "./"])(
      "rejects the blank or root sourceFolderPath %j with a flat 400",
      async (sourceFolderPath) => {
        mockGetProfile.mockResolvedValue(makeProfile());

        const response = await request("PUT", "/profiles/profile-1", { sourceFolderPath });

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "A source folder is required" });
        expect(mockUpdateProfile).not.toHaveBeenCalled();
      },
    );

    it("stores a leading-slash source folder path without the leading slash", async () => {
      const existing = makeProfile({ sourceFolderPath: "onyx/NoteAir5C/Notebooks" });
      mockGetProfile.mockResolvedValue(existing);
      mockUpdateProfile.mockResolvedValue(undefined);

      const response = await request("PUT", "/profiles/profile-1", {
        sourceFolderPath: "/onyx/Other/Notebooks",
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as SyncProfile;
      expect(body.sourceFolderPath).toBe("onyx/Other/Notebooks");
      expect(mockUpdateProfile).toHaveBeenCalledWith(
        expect.anything(),
        "petroglyph-sync-profiles-test",
        "user-42",
        "profile-1",
        expect.objectContaining({ sourceFolderPath: "onyx/Other/Notebooks" }),
      );
    });

    it("returns 404 when profile not found", async () => {
      mockGetProfile.mockResolvedValue(null);

      const response = await request("PUT", "/profiles/profile-1", { name: "New Name" });

      expect(response.status).toBe(404);
    });

    it("returns 404 when profile belongs to a different user", async () => {
      const profile = makeProfile({ userId: "other-user" });
      mockGetProfile.mockResolvedValue(profile);

      const response = await request("PUT", "/profiles/profile-1", { name: "New Name" });

      expect(response.status).toBe(404);
    });

    it("returns 400 for invalid body fields", async () => {
      const existing = makeProfile();
      mockGetProfile.mockResolvedValue(existing);

      const response = await request("PUT", "/profiles/profile-1", {
        pollingIntervalMinutes: -1,
      });

      expect(response.status).toBe(400);
    });

    it("stores active: true on the profile when the request activates it", async () => {
      const existing = makeProfile({ active: false });
      mockGetProfile.mockResolvedValue(existing);
      mockListProfiles.mockResolvedValue([existing]);
      mockUpdateProfile.mockResolvedValue(undefined);

      const response = await request("PUT", "/profiles/profile-1", { active: true });

      expect(response.status).toBe(200);
      expect(mockUpdateProfile.mock.calls[0]?.[4]).toMatchObject({ active: true });
      const body = (await response.json()) as SyncProfile & {
        deactivatedProfileIds: string[];
      };
      expect(body.active).toBe(true);
      expect(body.deactivatedProfileIds).toEqual([]);
    });

    it("deactivates the previously active profile in the same request", async () => {
      const target = makeProfile({ profileId: "profile-1", active: false });
      const previouslyActive = makeProfile({ profileId: "profile-2", active: true });
      mockGetProfile.mockResolvedValue(target);
      mockListProfiles.mockResolvedValue([target, previouslyActive]);
      mockUpdateProfile.mockResolvedValue(undefined);

      const response = await request("PUT", "/profiles/profile-1", { active: true });

      expect(response.status).toBe(200);
      expect(profileWrites()).toEqual([
        { profileId: "profile-1", attributes: ["active", "updatedAt"] },
        { profileId: "profile-2", attributes: ["active", "updatedAt"] },
      ]);
      const body = (await response.json()) as { deactivatedProfileIds: string[] };
      expect(body.deactivatedProfileIds).toEqual(["profile-2"]);
    });

    it("rejects unknown body keys instead of ignoring them", async () => {
      mockGetProfile.mockResolvedValue(makeProfile({ active: false }));

      const response = await request("PUT", "/profiles/profile-1", { actve: true });

      expect(response.status).toBe(400);
      expect(mockUpdateProfile).not.toHaveBeenCalled();
    });

    it("rejects a destination, because a profile no longer carries one", async () => {
      mockGetProfile.mockResolvedValue(makeProfile());

      const response = await request("PUT", "/profiles/profile-1", {
        destinationVaultPath: "archive",
      });

      expect(response.status).toBe(400);
      expect(mockUpdateProfile).not.toHaveBeenCalled();
    });

    it("rejects deactivating the active profile", async () => {
      mockGetProfile.mockResolvedValue(makeProfile({ active: true }));

      const response = await request("PUT", "/profiles/profile-1", { active: false });

      expect(response.status).toBe(409);
      expect(mockUpdateProfile).not.toHaveBeenCalled();
    });

    it.each([
      { label: "rename", body: { name: "Renamed" } },
      { label: "deactivation", body: { active: false } },
      { label: "disable", body: { enabled: false } },
      { label: "invalid source folder", body: { sourceFolderPath: "" } },
    ])("answers the flat 410 for a deleted active profile on a $label body", async ({ body }) => {
      mockGetProfile.mockResolvedValue(
        makeProfile({ active: true, deletedAt: "2024-03-03T00:00:00.000Z" }),
      );

      const response = await request("PUT", "/profiles/profile-1", body);

      expect(response.status).toBe(410);
      expect(await response.json()).toEqual({ error: "This profile has been deleted." });
      expect(mockUpdateProfile).not.toHaveBeenCalled();
    });

    it("accepts partial updates with multiple fields", async () => {
      const existing = makeProfile();
      mockGetProfile.mockResolvedValue(existing);
      mockUpdateProfile.mockResolvedValue(undefined);

      const response = await request("PUT", "/profiles/profile-1", {
        enabled: false,
        pollingIntervalMinutes: 10,
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as SyncProfile;
      expect(body.enabled).toBe(false);
      expect(body.pollingIntervalMinutes).toBe(10);
    });

    it("answers 410 when the write's condition finds the profile deleted", async () => {
      mockGetProfile.mockResolvedValue(makeProfile());
      // The row can be deleted between the read and the write, so the condition
      // is the guard that holds, and its failure is the client's 410.
      mockUpdateProfile.mockRejectedValue(
        Object.assign(new Error("The conditional request failed"), {
          name: "ConditionalCheckFailedException",
        }),
      );

      const response = await request("PUT", "/profiles/profile-1", { name: "Renamed" });

      expect(response.status).toBe(410);
    });
  });

  describe("DELETE /profiles/:id", () => {
    it("answers 200 for an already fully deleted profile without deleting records or promoting another profile", async () => {
      const deletedProfile = makeProfile({
        deletedAt: "2024-03-03T00:00:00.000Z",
        active: true,
      });
      const otherActive = makeProfile({ profileId: "profile-2", active: true });
      mockGetProfile.mockResolvedValue(deletedProfile);
      mockSoftDeleteProfile.mockResolvedValue("already-deleted");
      mockDbSend.mockResolvedValue({ Items: [] });
      mockListProfiles.mockResolvedValue([otherActive]);

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(mockSoftDeleteProfile).toHaveBeenCalledOnce();
      const deleteCommands = mockDbSend.mock.calls.filter(
        ([command]) => command instanceof DeleteCommand,
      );
      expect(deleteCommands).toHaveLength(0);
      expect(mockUpdateProfile).not.toHaveBeenCalled();
    });

    it("answers 404 when the row is gone by the time the write runs", async () => {
      mockGetProfile.mockResolvedValue(makeProfile());
      mockSoftDeleteProfile.mockResolvedValue("missing");

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(404);
    });

    it("returns 404 when profile not found", async () => {
      mockGetProfile.mockResolvedValue(null);

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(404);
    });

    it("returns 404 when profile belongs to a different user", async () => {
      const profile = makeProfile({ userId: "other-user" });
      mockGetProfile.mockResolvedValue(profile);

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(404);
    });

    it("promotes the most-recently-created other profile to active when deleted profile was active", async () => {
      const deletedProfile = makeProfile({ active: true, profileId: "profile-1" });
      const olderProfile = makeProfile({
        profileId: "profile-2",
        createdAt: "2023-01-01T00:00:00.000Z",
        active: false,
      });
      const newerProfile = makeProfile({
        profileId: "profile-3",
        createdAt: "2024-06-01T00:00:00.000Z",
        active: false,
      });

      mockGetProfile.mockResolvedValue(deletedProfile);
      mockSoftDeleteProfile.mockResolvedValue("deleted");
      mockDbSend.mockResolvedValue({ Items: [] });
      mockListProfiles.mockResolvedValue([olderProfile, newerProfile]);
      mockUpdateProfile.mockResolvedValue(undefined);

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(mockUpdateProfile).toHaveBeenCalledOnce();
      expect(profileWrites()).toEqual([
        { profileId: "profile-3", attributes: ["active", "updatedAt"] },
      ]);
      const promotion = mockUpdateProfile.mock.calls[0]?.[4] as { active?: boolean };
      expect(promotion.active).toBe(true);
    });

    it("does not promote any profile when no other profiles exist", async () => {
      const activeProfile = makeProfile({ active: true });
      mockGetProfile.mockResolvedValue(activeProfile);
      mockSoftDeleteProfile.mockResolvedValue("deleted");
      mockDbSend.mockResolvedValue({ Items: [] });
      mockListProfiles.mockResolvedValue([]);

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(mockUpdateProfile).not.toHaveBeenCalled();
    });

    it("does not promote any profile when deleted profile was not active", async () => {
      const profile = makeProfile({ active: false });
      const other = makeProfile({ profileId: "profile-2", active: true });
      mockGetProfile.mockResolvedValue(profile);
      mockSoftDeleteProfile.mockResolvedValue("deleted");
      mockDbSend.mockResolvedValue({ Items: [] });
      mockListProfiles.mockResolvedValue([other]);

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(200);
      expect(mockUpdateProfile).not.toHaveBeenCalled();
    });

    it("deletes file_records for the profile", async () => {
      const profile = makeProfile();
      mockGetProfile.mockResolvedValue(profile);
      mockSoftDeleteProfile.mockResolvedValue("deleted");
      mockListProfiles.mockResolvedValue([]);
      mockDbSend
        .mockResolvedValueOnce({
          Items: [{ profileId: "profile-1", fileId: "file-a" }],
        })
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ Items: [] });

      const response = await request("DELETE", "/profiles/profile-1");

      expect(response.status).toBe(200);
      const dbCalls = mockDbSend.mock.calls;
      const queryCall = dbCalls.find(
        (call) => (call[0] as { input?: unknown }) instanceof QueryCommand,
      );
      expect(queryCall).toBeDefined();
      const deleteCall = dbCalls.find(
        (call) =>
          (call[0] as { input?: unknown }) instanceof DeleteCommand &&
          (call[0] as { input: { Key: { fileId: string } } }).input.Key.fileId === "file-a",
      );
      expect(deleteCall).toBeDefined();
    });

    it("completes legacy record cleanup on a retry after the delete write fails", async () => {
      const liveProfile = makeProfile({ profileId: "profile-1", active: true });
      const deletedProfile = makeProfile({
        profileId: "profile-1",
        active: true,
        deletedAt: "2024-03-03T00:00:00.000Z",
      });
      const other = makeProfile({
        profileId: "profile-2",
        active: false,
        createdAt: "2024-06-01T00:00:00.000Z",
      });
      mockGetProfile.mockResolvedValueOnce(liveProfile).mockResolvedValueOnce(deletedProfile);
      mockSoftDeleteProfile
        .mockResolvedValueOnce("deleted")
        .mockResolvedValueOnce("already-deleted");
      mockDbSend
        .mockResolvedValueOnce({ Items: [{ profileId: "profile-1", fileId: "file-a" }] })
        .mockRejectedValueOnce(new Error("DeleteItem failed"))
        .mockResolvedValueOnce({ Items: [{ profileId: "profile-1", fileId: "file-a" }] })
        .mockResolvedValueOnce({});
      mockListProfiles.mockResolvedValue([other]);
      mockUpdateProfile.mockResolvedValue(undefined);

      const failed = await request("DELETE", "/profiles/profile-1");
      const retried = await request("DELETE", "/profiles/profile-1");

      expect(failed.status).toBe(500);
      expect(retried.status).toBe(200);
      expect(mockSoftDeleteProfile).toHaveBeenCalledTimes(2);
      expect(mockDbSend).toHaveBeenCalledTimes(4);
      expect(profileWrites()).toEqual([
        { profileId: "profile-2", attributes: ["active", "updatedAt"] },
      ]);
    });

    it("completes active-profile promotion on a retry after the promotion write fails", async () => {
      const liveProfile = makeProfile({ profileId: "profile-1", active: true });
      const deletedProfile = makeProfile({
        profileId: "profile-1",
        active: true,
        deletedAt: "2024-03-03T00:00:00.000Z",
      });
      const other = makeProfile({
        profileId: "profile-2",
        active: false,
        createdAt: "2024-06-01T00:00:00.000Z",
      });
      mockGetProfile.mockResolvedValueOnce(liveProfile).mockResolvedValueOnce(deletedProfile);
      mockSoftDeleteProfile
        .mockResolvedValueOnce("deleted")
        .mockResolvedValueOnce("already-deleted");
      mockDbSend.mockResolvedValue({ Items: [] });
      mockListProfiles.mockResolvedValue([other]);
      mockUpdateProfile
        .mockRejectedValueOnce(new Error("UpdateItem failed"))
        .mockResolvedValueOnce(undefined);

      const failed = await request("DELETE", "/profiles/profile-1");
      const retried = await request("DELETE", "/profiles/profile-1");

      expect(failed.status).toBe(500);
      expect(retried.status).toBe(200);
      expect(mockSoftDeleteProfile).toHaveBeenCalledTimes(2);
      expect(profileWrites()).toEqual([
        { profileId: "profile-2", attributes: ["active", "updatedAt"] },
        { profileId: "profile-2", attributes: ["active", "updatedAt"] },
      ]);
      expect((mockUpdateProfile.mock.calls[1]?.[4] as { active?: boolean }).active).toBe(true);
    });
  });
});
