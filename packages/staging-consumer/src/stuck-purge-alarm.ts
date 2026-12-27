import { z } from "zod";

/** A soft-deleted profile with no purge marker waits longer than this and alarms. */
export const STUCK_PURGE_AGE_MS = 60 * 60 * 1000;

/** The CloudWatch namespace and metric name the scheduled check publishes. */
export const STUCK_PURGE_METRIC_NAMESPACE = "Petroglyph/ProfilePurge";
export const STUCK_PURGE_METRIC_NAME = "StuckPurgeProfiles";

/** The profile attributes the stuck-purge scan reads from `sync_profiles`. */
export const profilePurgeStateSchema = z.object({
  profileId: z.string().min(1),
  deletedAt: z.iso.datetime().optional(),
  purgedAt: z.iso.datetime().optional(),
});

export type ProfilePurgeState = z.infer<typeof profilePurgeStateSchema>;

/**
 * True when a soft-deleted profile has waited more than an hour for its purge
 * marker. A live profile, a purged profile and a profile deleted exactly an hour
 * ago are all not stuck.
 */
export function isStuckPurge(profile: ProfilePurgeState, nowMs: number): boolean {
  if (profile.deletedAt === undefined || profile.purgedAt !== undefined) {
    return false;
  }
  const deletedAtMs = Date.parse(profile.deletedAt);
  return !Number.isNaN(deletedAtMs) && nowMs - deletedAtMs > STUCK_PURGE_AGE_MS;
}

/** The profiles on this page whose purge is stuck at `nowMs`. */
export function selectStuckPurges(
  profiles: readonly ProfilePurgeState[],
  nowMs: number,
): ProfilePurgeState[] {
  return profiles.filter((profile) => isStuckPurge(profile, nowMs));
}

/** An Embedded Metric Format document CloudWatch turns into the custom metric. */
export interface StuckPurgeMetricDocument {
  readonly _aws: {
    readonly Timestamp: string;
    readonly CloudWatchMetrics: readonly {
      readonly Namespace: string;
      readonly Dimensions: readonly (readonly string[])[];
      readonly Metrics: readonly { readonly Name: string; readonly Unit: string }[];
    }[];
  };
  readonly Environment: string;
  readonly StuckPurgeProfiles: number;
}

/**
 * Builds the EMF document carrying the stuck-profile count. EMF lets CloudWatch
 * publish the metric from the Lambda's log stream, so the function needs no
 * `cloudwatch:PutMetricData` grant (which has no resource-level ARN).
 */
export function buildStuckPurgeMetricDocument(options: {
  readonly count: number;
  readonly environment: string;
  readonly timestamp: Date;
}): StuckPurgeMetricDocument {
  return {
    _aws: {
      Timestamp: options.timestamp.toISOString(),
      CloudWatchMetrics: [
        {
          Namespace: STUCK_PURGE_METRIC_NAMESPACE,
          Dimensions: [["Environment"]],
          Metrics: [{ Name: STUCK_PURGE_METRIC_NAME, Unit: "Count" }],
        },
      ],
    },
    Environment: options.environment,
    StuckPurgeProfiles: options.count,
  };
}

export interface StuckPurgeAlarmHandlerDeps {
  readonly scanPurgeCandidates: () => Promise<readonly ProfilePurgeState[]>;
  readonly publishStuckPurgeCount: (count: number) => Promise<void>;
  readonly now?: () => Date;
}

/**
 * The scheduled check: scan the deleted-but-unpurged candidates, count the ones
 * whose deletion is older than an hour, and publish the count. A metric is
 * published on every run, including zero, so the alarm clears when the stuck
 * profiles drain.
 */
export function createStuckPurgeAlarmHandler(
  deps: StuckPurgeAlarmHandlerDeps,
): () => Promise<void> {
  const now = deps.now ?? (() => new Date());

  return async () => {
    const candidates = await deps.scanPurgeCandidates();
    const count = selectStuckPurges(candidates, now().getTime()).length;
    await deps.publishStuckPurgeCount(count);
  };
}
