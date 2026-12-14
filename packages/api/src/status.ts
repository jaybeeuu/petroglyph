import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { defineEndpoint } from "@petroglyph/contracts/hono";
import { getStatus } from "@petroglyph/contracts/operations";
import { defaultProfileIdForUser, isDeletedProfile, listProfiles } from "@petroglyph/core";
import type { AppContext } from "./auth-middleware.js";
import { docClient } from "./db.js";
import { readSubscriptionState } from "./subscriptions.js";
import { syncProfilesTableName } from "./tables.js";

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

/**
 * What a SyncProfile read says about the profile: a live row, a row carrying
 * `deletedAt`, or no row at all. The three are separate answers, so the caller
 * matches on `kind` instead of reading a pair of booleans that conflates them.
 */
type SyncProfileStatus =
  | { kind: "live"; oneDriveConnected: boolean }
  | { kind: "deleted" }
  | { kind: "missing" };

/**
 * What the registry said, counted over the profiles that returned a row. The
 * denominator is `rowsRead`, not the number of live profiles: a subscription
 * in flight, or a profile that never had a row, has no opinion to count.
 */
interface SubscriptionSummary {
  rowsRead: number;
  failedRows: number;
  activeRows: number;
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
        TableName: syncProfilesTableName(),
        Key: { userId, profileId: defaultProfileIdForUser(userId) },
      }),
    );
    return parseSyncProfileStatus(result.Item);
  } catch (err) {
    console.error("[status] Failed to fetch SyncProfile from DynamoDB", err);
    return { kind: "missing" };
  }
}

/**
 * The profiles a connection still serves. A profile carrying `deletedAt` is
 * gone, so its subscription says nothing about the connection.
 *
 * This list is the input set, not the denominator. `POST /onedrive/connect`
 * still writes a legacy `default` profile row that never gets a registry row,
 * so counting every listed profile would leave the denominator permanently
 * larger than the numerator and make `reconnect_required` unreachable for
 * anyone who ever connected.
 */
async function fetchLiveProfileIds(userId: string): Promise<string[]> {
  try {
    const profiles = await listProfiles(docClient(), syncProfilesTableName(), userId);
    return profiles
      .filter((profile) => !isDeletedProfile(profile))
      .map((profile) => profile.profileId);
  } catch (err) {
    console.error("[status] Failed to list SyncProfiles from DynamoDB", err);
    return [];
  }
}

async function summariseSubscriptions(profileIds: string[]): Promise<SubscriptionSummary> {
  try {
    const states = await Promise.all(profileIds.map(readSubscriptionState));
    return {
      rowsRead: states.filter((state) => state !== null).length,
      failedRows: states.filter((state) => state === "failed").length,
      activeRows: states.filter((state) => state === "active").length,
    };
  } catch (err) {
    console.error("[status] Failed to read subscription states from DynamoDB", err);
    return { rowsRead: 0, failedRows: 0, activeRows: 0 };
  }
}

/**
 * `reconnect_required` is derived, never stored: a connection needs reconnect
 * only when at least one registry row was read and every row read is `failed`,
 * and one active row clears it. A profile with no row — a queue behind, or the
 * legacy `default` row — cannot defeat the rule. When the registry says
 * nothing, the stored connection marker answers as it always has.
 */
function deriveOneDriveStatus(options: {
  summary: SubscriptionSummary;
  syncProfileStatus: SyncProfileStatus;
}): OneDriveStatus {
  const { summary, syncProfileStatus } = options;

  if (summary.rowsRead > 0 && summary.failedRows === summary.rowsRead) {
    return "reconnect_required";
  }
  if (summary.activeRows > 0) {
    return "connected";
  }
  if (syncProfileStatus.kind === "live") {
    return syncProfileStatus.oneDriveConnected ? "connected" : "reconnect_required";
  }
  return "never_connected";
}

export const getStatusEndpoint = defineEndpoint(getStatus, async (_input, c: AppContext) => {
  const username = c.get("username");
  const userId = c.get("userId");

  const [syncProfileStatus, liveProfileIds] = await Promise.all([
    fetchSyncProfileStatus(userId),
    fetchLiveProfileIds(userId),
  ]);

  // Every profile-scoped route answers 410 once `deletedAt` is set, status
  // included, so the client stops asking. The body carries no status: a plugin
  // that read a soft-deleted profile as "every file vanished" would empty the
  // vault, which is the one thing deletion must never do.
  if (syncProfileStatus.kind === "deleted") {
    return c.json({ error: "This profile has been deleted." }, 410);
  }

  const summary = await summariseSubscriptions(liveProfileIds);
  const oneDriveStatus = deriveOneDriveStatus({ summary, syncProfileStatus });

  const body: StatusResponse = {
    github: { connected: true, username },
    oneDrive: { connected: oneDriveStatus === "connected" },
    oneDriveStatus,
  };

  return c.json(body);
});
