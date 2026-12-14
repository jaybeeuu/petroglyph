import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { defineEndpoint } from "@petroglyph/contracts/hono";
import { getStatus } from "@petroglyph/contracts/operations";
import { defaultProfileIdForUser } from "@petroglyph/core";
import type { AppContext } from "./auth-middleware.js";
import { docClient } from "./db.js";

export type OneDriveStatus =
  | "connected"
  | "disconnected"
  | "never_connected"
  | "reconnect_required";

export interface StatusResponse {
  github: { connected: boolean; username?: string };
  oneDrive: { connected: boolean };
  oneDriveStatus: OneDriveStatus;
}

function syncProfilesTable(): string {
  return process.env["SYNC_PROFILES_TABLE"] ?? "petroglyph-sync-profiles-default";
}

function usersTable(): string {
  return process.env["USERS_TABLE"] ?? "petroglyph-users-default";
}

interface UserStatusRecord {
  oneDriveStatus?: string;
}

/**
 * What a SyncProfile read says about the profile: a live row, a row carrying
 * `deletedAt`, or no row at all. The three are separate answers, so the caller
 * matches on `kind` instead of reading a pair of booleans that conflates them.
 */
type SyncProfileStatus =
  | { kind: "live"; oneDriveConnected: boolean }
  | { kind: "deleted" }
  | { kind: "missing" };

function parseUserStatus(item: unknown): UserStatusRecord {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    return {};
  }

  const value = item as { [key: string]: unknown };
  return typeof value["oneDriveStatus"] === "string"
    ? { oneDriveStatus: value["oneDriveStatus"] }
    : {};
}

function parseSyncProfileStatus(item: unknown): SyncProfileStatus {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    return { kind: "missing" };
  }

  const value = item as { [key: string]: unknown };
  if (typeof value["deletedAt"] === "string") {
    return { kind: "deleted" };
  }

  return { kind: "live", oneDriveConnected: value["oneDriveConnected"] === true };
}

async function fetchSyncProfileStatus(userId: string): Promise<SyncProfileStatus> {
  try {
    const result = await docClient().send(
      new GetCommand({
        TableName: syncProfilesTable(),
        Key: { userId, profileId: defaultProfileIdForUser(userId) },
      }),
    );
    return parseSyncProfileStatus(result.Item);
  } catch (err) {
    console.error("[status] Failed to fetch SyncProfile from DynamoDB", err);
    return { kind: "missing" };
  }
}

async function fetchStoredReconnectRequired(userId: string): Promise<boolean> {
  try {
    const result = await docClient().send(
      new GetCommand({
        TableName: usersTable(),
        Key: { userId },
      }),
    );
    const { oneDriveStatus } = parseUserStatus(result.Item);

    if (oneDriveStatus === "reconnect_required" || oneDriveStatus === "disconnected") {
      return true;
    }
    return false;
  } catch (err) {
    console.error("[status] Failed to fetch user record from DynamoDB", err);
    return false;
  }
}

export const getStatusEndpoint = defineEndpoint(getStatus, async (_input, c: AppContext) => {
  const username = c.get("username");
  const userId = c.get("userId");

  const [syncProfileStatus, storedReconnectRequired] = await Promise.all([
    fetchSyncProfileStatus(userId),
    fetchStoredReconnectRequired(userId),
  ]);

  // Every profile-scoped route answers 410 once `deletedAt` is set, status
  // included, so the client stops asking. The body carries no status: a plugin
  // that read a soft-deleted profile as "every file vanished" would empty the
  // vault, which is the one thing deletion must never do.
  if (syncProfileStatus.kind === "deleted") {
    return c.json({ error: "This profile has been deleted." }, 410);
  }

  const oneDriveConnected =
    syncProfileStatus.kind === "live" && syncProfileStatus.oneDriveConnected;
  const oneDriveStatus = storedReconnectRequired
    ? "reconnect_required"
    : oneDriveConnected
      ? "connected"
      : syncProfileStatus.kind === "live"
        ? "reconnect_required"
        : "never_connected";

  const body: StatusResponse = {
    github: { connected: true, username },
    oneDrive: { connected: oneDriveStatus === "connected" && oneDriveConnected },
    oneDriveStatus,
  };

  return c.json(body);
});
