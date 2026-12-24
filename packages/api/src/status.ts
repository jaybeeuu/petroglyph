import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { defineEndpoint } from "@petroglyph/contracts/hono";
import { getStatus, type OneDriveStatus } from "@petroglyph/contracts/operations";
import { listProfiles, type SyncProfile, type TokenRecord } from "@petroglyph/core";
import type { AppContext } from "./auth-middleware.js";
import { docClient } from "./db.js";
import { ONEDRIVE_PROVIDER, readConnection } from "./token-vault.js";
import { usersTableName } from "./user-record.js";

export type { OneDriveStatus };

export interface StatusResponse {
  github: { connected: boolean; username?: string };
  oneDrive: { connected: boolean };
  oneDriveStatus: OneDriveStatus;
}

const userStatusRecordSchema = z.object({
  oneDriveStatus: z.string().optional(),
});

type UserStatusRecord = z.infer<typeof userStatusRecordSchema>;

function syncProfilesTableName(): string {
  return process.env["SYNC_PROFILES_TABLE"] ?? "petroglyph-sync-profiles-default";
}

function parseUserStatus(item: unknown): UserStatusRecord {
  const parsed = userStatusRecordSchema.safeParse(item);
  return parsed.success ? parsed.data : {};
}

/**
 * The stored connection, or null when onboarding never completed. This is the
 * authority for the connection state; a profile says nothing about it.
 */
async function fetchConnection(userId: string): Promise<TokenRecord | null> {
  try {
    return await readConnection(docClient(), userId, ONEDRIVE_PROVIDER);
  } catch (err) {
    console.error("[status] Failed to read the OneDrive connection", err);
    return null;
  }
}

async function fetchUserStatus(userId: string): Promise<UserStatusRecord> {
  try {
    const result = await docClient().send(
      new GetCommand({
        TableName: usersTableName(),
        Key: { userId },
      }),
    );
    return parseUserStatus(result.Item);
  } catch (err) {
    console.error("[status] Failed to fetch user record from DynamoDB", err);
    return {};
  }
}

/**
 * What the caller's profile rows say: at least one live profile, only
 * soft-deleted profiles, or nothing live. Called only when a connection is
 * established, so a disconnected user never pays for the read. A failed read
 * reports presence, because an unknown state must not prompt a user to create a
 * profile they may already have.
 */
type ProfilePresence = { kind: "live"; hasProfile: boolean } | { kind: "deleted" };

async function fetchProfilePresence(userId: string): Promise<ProfilePresence> {
  try {
    const profiles = await listProfiles(docClient(), syncProfilesTableName(), userId, {
      includeDeleted: true,
    });
    const live = profiles.some((candidate: SyncProfile) => candidate.deletedAt === undefined);
    if (!live && profiles.some((candidate: SyncProfile) => candidate.deletedAt !== undefined)) {
      return { kind: "deleted" };
    }
    return { kind: "live", hasProfile: live };
  } catch (err) {
    console.error("[status] Failed to fetch profiles from DynamoDB", err);
    return { kind: "live", hasProfile: true };
  }
}

export const getStatusEndpoint = defineEndpoint(getStatus, async (_input, c: AppContext) => {
  const username = c.get("username");
  const userId = c.get("userId");

  const [connection, userStatus] = await Promise.all([
    fetchConnection(userId),
    fetchUserStatus(userId),
  ]);

  // The connection is the only authority: the vault row holds the grant and
  // whether it died, and the user record holds the lifecycle mark. Profile
  // presence comes from the profile store only when a connection is live, and
  // no profile attribute can flip a connected user to reconnect_required or
  // the reverse.
  const reconnectRequired =
    connection?.reconnectRequired === true || userStatus.oneDriveStatus === "reconnect_required";
  const hasConnection = connection !== null || userStatus.oneDriveStatus === "connected";

  let oneDriveStatus: OneDriveStatus;
  if (reconnectRequired) {
    oneDriveStatus = "reconnect_required";
  } else if (!hasConnection) {
    oneDriveStatus = "never_connected";
  } else {
    const presence = await fetchProfilePresence(userId);
    // A soft-deleted profile is gone, not absent: status carries the same flat
    // 410 as the other profile-scoped routes so a plugin stops instead of
    // reading the deleted profile as "every file vanished".
    if (presence.kind === "deleted") {
      return c.json({ error: "This profile has been deleted." }, 410);
    }
    oneDriveStatus = presence.hasProfile ? "connected" : "connected_no_profile";
  }

  const body: StatusResponse = {
    github: { connected: true, username },
    oneDrive: {
      connected: oneDriveStatus === "connected" || oneDriveStatus === "connected_no_profile",
    },
    oneDriveStatus,
  };

  return c.json(body);
});
