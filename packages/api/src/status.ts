import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { defineEndpoint } from "@petroglyph/contracts/hono";
import { getStatus } from "@petroglyph/contracts/operations";
import { defaultProfileIdForUser, isDeletedProfile, listProfiles } from "@petroglyph/core";
import type { AppContext } from "./auth-middleware.js";
import { docClient } from "./db.js";
import { readSubscription, type SubscriptionReadResult } from "./subscriptions.js";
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
 * What a SyncProfile read says about the profile: a live row, or no usable row
 * (absent or carrying `deletedAt`). A soft-deleted profile is not a live marker,
 * so `/status` does not read its `oneDriveConnected`.
 */
type SyncProfileStatus = { kind: "live"; oneDriveConnected: boolean } | { kind: "missing" };

/** What the connection's registry rows say, counted over its live profiles. */
interface SubscriptionSummary {
  liveProfiles: number;
  failedProfiles: number;
  activeProfiles: number;
}

type LiveProfilesResult = { kind: "profiles"; profileIds: string[] } | { kind: "error" };

function parseSyncProfileStatus(item: unknown): SyncProfileStatus {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    return { kind: "missing" };
  }

  const value = item as { [key: string]: unknown };
  if (typeof value["deletedAt"] === "string") {
    return { kind: "missing" };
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
 * gone, so its subscription says nothing about the connection and it is not
 * counted in the live set.
 */
async function fetchLiveProfileIds(userId: string): Promise<LiveProfilesResult> {
  try {
    const profiles = await listProfiles(docClient(), syncProfilesTableName(), userId);
    return {
      kind: "profiles",
      profileIds: profiles
        .filter((profile) => !isDeletedProfile(profile))
        .map((profile) => profile.profileId),
    };
  } catch (err) {
    console.error("[status] Failed to list SyncProfiles from DynamoDB", err);
    return { kind: "error" };
  }
}

async function summariseSubscriptions(profileIds: string[]): Promise<SubscriptionSummary> {
  const results = await Promise.allSettled(
    profileIds.map((profileId) => readSubscription(profileId)),
  );
  const reads = results.map((result): SubscriptionReadResult => {
    if (result.status === "fulfilled") {
      return result.value;
    }
    console.error("[status] Failed to read a profile's subscription state", result.reason);
    return { kind: "error" };
  });

  return {
    liveProfiles: profileIds.length,
    failedProfiles: reads.filter((read) => read.kind === "state" && read.state === "failed").length,
    activeProfiles: reads.filter((read) => read.kind === "state" && read.state === "active").length,
  };
}

/**
 * `reconnect_required` is derived, never stored: a connection needs reconnect
 * only when there is at least one live profile and every live profile's
 * registry row is `failed`, and one `active` row clears it. Any other answer —
 * pending, missing, invalid, errored, zero live profiles, or a failed profile
 * list — stops the rule, and the legacy connection marker answers as it did
 * before the registry is populated.
 */
function deriveOneDriveStatus(options: {
  summary: SubscriptionSummary;
  syncProfileStatus: SyncProfileStatus;
}): OneDriveStatus {
  const { summary, syncProfileStatus } = options;

  if (summary.liveProfiles > 0 && summary.failedProfiles === summary.liveProfiles) {
    return "reconnect_required";
  }
  if (summary.activeProfiles > 0) {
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

  const [syncProfileStatus, liveProfiles] = await Promise.all([
    fetchSyncProfileStatus(userId),
    fetchLiveProfileIds(userId),
  ]);

  // Without the profile list the live set is unknown, so no registry row can
  // count and the legacy marker answers, as for every other unknown.
  const summary =
    liveProfiles.kind === "error"
      ? { liveProfiles: 0, failedProfiles: 0, activeProfiles: 0 }
      : await summariseSubscriptions(liveProfiles.profileIds);
  const oneDriveStatus = deriveOneDriveStatus({ summary, syncProfileStatus });

  const body: StatusResponse = {
    github: { connected: true, username },
    oneDrive: { connected: oneDriveStatus === "connected" },
    oneDriveStatus,
  };

  return c.json(body);
});
