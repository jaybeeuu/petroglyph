import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import {
  subscriptionRegistryItemSchema,
  type SubscriptionRegistryItem,
} from "@petroglyph/contracts";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mockSend = vi.hoisted(() => vi.fn().mockResolvedValue({}));

vi.mock("./db.js", () => ({
  docClient: () => ({ send: mockSend }),
}));

import { createApp } from "./app.js";
import { resetKeyCache } from "./jwt.js";

const app = createApp();

/** A registry row's state, as the contract names it; a typo cannot read as "no row". */
type SubscriptionState = SubscriptionRegistryItem["subscriptionState"];

const SYNC_PROFILES_TABLE = "petroglyph-sync-profiles-status-test";
const GRAPH_SUBSCRIPTIONS_TABLE = "petroglyph-graph-subscriptions-status-test";

describe("GET /status", () => {
  let privateKey: CryptoKey;
  let publicKeyPem: string;
  let unexpectedTables: string[] = [];

  /** A stored profile row, with every attribute the profile schema names. */
  interface ProfileRow {
    [attribute: string]: unknown;
  }

  function createProfileRow(overrides: ProfileRow & { profileId: string }): ProfileRow {
    return {
      userId: "user-42",
      name: "A profile",
      sourceFolderPath: "Notes",
      pollingIntervalMinutes: 5,
      enabled: true,
      active: true,
      initialSyncEnabled: true,
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
      ...overrides,
    };
  }

  function createRegistryRow(
    profileId: string,
    subscriptionState: SubscriptionState,
  ): { [key: string]: unknown } {
    return subscriptionRegistryItemSchema.parse({
      profileId,
      provider: "onedrive",
      root: "/drives/drive-1/root",
      folderItemId: "item-root",
      ...(subscriptionState === "active"
        ? {
            subscriptionId: `sub-${profileId}`,
            clientStateSecret: `secret-${profileId}`,
            expiry: 1_800_000_000,
          }
        : {}),
      subscriptionState,
    });
  }

  beforeAll(async () => {
    const keyPair = await generateKeyPair("RS256");
    privateKey = keyPair.privateKey as CryptoKey;
    publicKeyPem = await exportSPKI(keyPair.publicKey);
  });

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("JWT_PUBLIC_KEY", publicKeyPem);
    vi.stubEnv("SYNC_PROFILES_TABLE", SYNC_PROFILES_TABLE);
    vi.stubEnv("GRAPH_SUBSCRIPTIONS_TABLE", GRAPH_SUBSCRIPTIONS_TABLE);
    unexpectedTables = [];
    resetKeyCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetKeyCache();
    expect(unexpectedTables).toEqual([]);
  });

  function unexpectedRead(tableName: string | undefined): Promise<never> {
    const name = tableName ?? "unknown";
    unexpectedTables.push(name);
    return Promise.reject(new Error(`Unexpected table read in status test: ${name}`));
  }

  function mockStatusReads(options?: {
    syncProfileItem?: { [key: string]: unknown };
    profiles?: ProfileRow[];
    subscriptionStates?: { [profileId: string]: SubscriptionState };
    subscriptionRows?: { [profileId: string]: { [key: string]: unknown } };
    rejectSubscriptionReads?: string[];
    rejectSyncProfile?: boolean;
    rejectProfiles?: boolean;
  }): void {
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof QueryCommand) {
        if (command.input.TableName !== SYNC_PROFILES_TABLE) {
          return unexpectedRead(command.input.TableName);
        }
        if (options?.rejectProfiles) {
          return Promise.reject(new Error("SyncProfiles unavailable"));
        }
        return Promise.resolve({ Items: options?.profiles ?? [] });
      }

      if (command instanceof GetCommand) {
        if (command.input.TableName === SYNC_PROFILES_TABLE) {
          if (options?.rejectSyncProfile) {
            return Promise.reject(new Error("SyncProfile unavailable"));
          }
          return Promise.resolve({ Item: options?.syncProfileItem });
        }

        if (command.input.TableName === GRAPH_SUBSCRIPTIONS_TABLE) {
          const profileId: unknown = command.input.Key?.["profileId"] as unknown;
          if (typeof profileId !== "string") {
            unexpectedTables.push(`${GRAPH_SUBSCRIPTIONS_TABLE}:missing-profileId-key`);
            return Promise.reject(new Error("Subscription registry read missing profileId key"));
          }
          if (options?.rejectSubscriptionReads?.includes(profileId)) {
            return Promise.reject(new Error("Subscription registry unavailable"));
          }
          const customRow = options?.subscriptionRows?.[profileId];
          if (customRow !== undefined) {
            return Promise.resolve({ Item: customRow });
          }
          const subscriptionState = options?.subscriptionStates?.[profileId];
          return Promise.resolve(
            subscriptionState === undefined
              ? {}
              : { Item: createRegistryRow(profileId, subscriptionState) },
          );
        }

        return unexpectedRead(command.input.TableName);
      }

      throw new Error("Unexpected DynamoDB command in status test");
    });
  }

  async function makeValidToken(userId = "user-42", username = "octocat"): Promise<string> {
    return new SignJWT({ username })
      .setProtectedHeader({ alg: "RS256" })
      .setSubject(userId)
      .setIssuer("petroglyph-api")
      .setAudience("petroglyph-plugin")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);
  }

  describe("authenticated request", () => {
    it("returns 200 with github connected status and username", async () => {
      mockStatusReads();
      const token = await makeValidToken("user-42", "octocat");

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({
        github: { connected: true, username: "octocat" },
        oneDrive: { connected: false },
        oneDriveStatus: "never_connected",
      });
    });

    it("returns connected status when SyncProfile has oneDriveConnected=true", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: true,
        },
      });
      const token = await makeValidToken("user-42");

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(true);
      expect(body.oneDriveStatus).toBe("connected");
    });

    it("reads the default profile under the id derived from the caller's user id", async () => {
      mockStatusReads();
      const token = await makeValidToken("user-42");

      await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      const profileRead = mockSend.mock.calls
        .map(([command]) => command as unknown)
        .find(
          (command): command is GetCommand =>
            command instanceof GetCommand && command.input.TableName === SYNC_PROFILES_TABLE,
        );
      expect(profileRead).toBeDefined();
      expect(profileRead?.input.Key).toEqual({
        userId: "user-42",
        profileId: "default:user-42",
      });
    });

    it("does not answer 410 for a soft-deleted default profile", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: true,
          deletedAt: "2024-03-03T00:00:00.000Z",
        },
        profiles: [createProfileRow({ profileId: "profile-a" })],
        subscriptionStates: { "profile-a": "failed" },
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(false);
      expect(body.oneDriveStatus).toBe("reconnect_required");
    });

    it("returns never_connected when no SyncProfile exists", async () => {
      mockStatusReads();
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(false);
      expect(body.oneDriveStatus).toBe("never_connected");
    });

    it("returns reconnect_required when a SyncProfile exists but is disconnected", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: false,
        },
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(false);
      expect(body.oneDriveStatus).toBe("reconnect_required");
    });

    it("reports reconnect_required when every live profile's subscription has failed", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: true,
        },
        profiles: [
          createProfileRow({ profileId: "profile-a" }),
          createProfileRow({ profileId: "profile-b" }),
        ],
        subscriptionStates: { "profile-a": "failed", "profile-b": "failed" },
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(false);
      expect(body.oneDriveStatus).toBe("reconnect_required");
    });

    it("does not report reconnect_required when a failed row sits beside a live profile with no row", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: true,
        },
        profiles: [
          createProfileRow({ profileId: "default:user-42" }),
          createProfileRow({ profileId: "profile-failed" }),
        ],
        subscriptionStates: { "profile-failed": "failed" },
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(true);
      expect(body.oneDriveStatus).toBe("connected");
    });

    it("falls back to the legacy marker when a live profile has no registry row", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: true,
        },
        profiles: [createProfileRow({ profileId: "default:user-42" })],
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(true);
      expect(body.oneDriveStatus).toBe("connected");
    });

    it("reports connected when one live profile's subscription is active", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: false,
        },
        profiles: [
          createProfileRow({ profileId: "profile-failed" }),
          createProfileRow({ profileId: "profile-active" }),
        ],
        subscriptionStates: { "profile-failed": "failed", "profile-active": "active" },
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(true);
      expect(body.oneDriveStatus).toBe("connected");
    });

    it("falls back to the legacy marker when one live profile is pending and another failed", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: true,
        },
        profiles: [
          createProfileRow({ profileId: "profile-failed" }),
          createProfileRow({ profileId: "profile-pending" }),
        ],
        subscriptionStates: { "profile-failed": "failed", "profile-pending": "pending" },
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(true);
      expect(body.oneDriveStatus).toBe("connected");
    });

    it("ignores a soft-deleted profile's failed subscription", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: true,
        },
        profiles: [
          createProfileRow({ profileId: "profile-gone", deletedAt: "2024-06-01T00:00:00.000Z" }),
        ],
        subscriptionStates: { "profile-gone": "failed" },
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(true);
      expect(body.oneDriveStatus).toBe("connected");
    });

    it("does not read the stored reconnect_required on the user record", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: true,
        },
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(true);
      expect(body.oneDriveStatus).toBe("connected");
    });

    it("ignores a registry row whose subscriptionState is not in the contract", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: true,
        },
        profiles: [createProfileRow({ profileId: "profile-a" })],
        subscriptionRows: {
          "profile-a": {
            profileId: "profile-a",
            provider: "onedrive",
            root: "/drives/drive-1/root",
            folderItemId: "item-root",
            subscriptionState: "paused",
            clientStateSecret: "secret-token",
          },
        },
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(true);
      expect(body.oneDriveStatus).toBe("connected");
      const warnCall = vi.mocked(console.warn).mock.calls[0] as
        | [string, { [key: string]: unknown }]
        | undefined;
      expect(warnCall?.[0]).toBe("[subscriptions] Invalid subscription registry row");
      expect(warnCall?.[1]).toMatchObject({
        table: GRAPH_SUBSCRIPTIONS_TABLE,
        profileId: "profile-a",
        provider: "onedrive",
      });
      const warnReason = warnCall?.[1]?.["reason"];
      expect(warnReason).toContain("subscriptionState");
      expect(JSON.stringify(warnCall)).not.toContain("secret-token");
    });

    it("ignores a failed registry row missing the contract's required root field", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: true,
        },
        profiles: [createProfileRow({ profileId: "profile-a" })],
        subscriptionRows: {
          "profile-a": {
            profileId: "profile-a",
            provider: "onedrive",
            folderItemId: "item-root",
            subscriptionState: "failed",
          },
        },
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(true);
      expect(body.oneDriveStatus).toBe("connected");
    });

    it("does not report connected when a registry read rejects beside a failed row", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: false,
        },
        profiles: [
          createProfileRow({ profileId: "profile-failed" }),
          createProfileRow({ profileId: "profile-unreadable" }),
        ],
        subscriptionStates: { "profile-failed": "failed" },
        rejectSubscriptionReads: ["profile-unreadable"],
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(false);
      expect(body.oneDriveStatus).toBe("reconnect_required");
    });

    it("keeps a successfully read active row when another registry read rejects", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: false,
        },
        profiles: [
          createProfileRow({ profileId: "profile-active" }),
          createProfileRow({ profileId: "profile-unreadable" }),
        ],
        subscriptionStates: { "profile-active": "active" },
        rejectSubscriptionReads: ["profile-unreadable"],
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(true);
      expect(body.oneDriveStatus).toBe("connected");
    });

    it("falls back to the legacy marker when the profile list cannot be read", async () => {
      mockStatusReads({
        syncProfileItem: {
          userId: "user-42",
          profileId: "default:user-42",
          oneDriveConnected: true,
        },
        rejectProfiles: true,
      });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(true);
      expect(body.oneDriveStatus).toBe("connected");
    });

    it("returns oneDrive.connected false when the SyncProfile lookup fails", async () => {
      mockStatusReads({ rejectSyncProfile: true });
      const token = await makeValidToken();

      const res = await app.request("/status", {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        oneDrive: { connected: boolean };
        oneDriveStatus: string;
      };
      expect(body.oneDrive.connected).toBe(false);
      expect(body.oneDriveStatus).toBe("never_connected");
    });
  });

  describe("unauthenticated request", () => {
    it("returns 401 when no Authorization header", async () => {
      const res = await app.request("/status");

      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "UNAUTHORIZED" });
    });

    it("returns 401 when Authorization header is not Bearer", async () => {
      const res = await app.request("/status", {
        headers: { Authorization: "Basic dXNlcjpwYXNz" },
      });

      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "UNAUTHORIZED" });
    });
  });
});
