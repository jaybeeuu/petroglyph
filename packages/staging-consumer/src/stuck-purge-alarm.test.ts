import { describe, expect, it, vi } from "vitest";
import {
  buildStuckPurgeMetricDocument,
  createStuckPurgeAlarmHandler,
  isStuckPurge,
  selectStuckPurges,
} from "./stuck-purge-alarm.js";

const NOW = new Date("2026-12-27T12:00:00.000Z");
const NOW_MS = NOW.getTime();

describe("stuck purge selection", () => {
  it("flags a deleted profile older than one hour with no purgedAt", () => {
    const profile = { profileId: "profile-1", deletedAt: "2026-12-27T10:59:59.999Z" };

    expect(isStuckPurge(profile, NOW_MS)).toBe(true);
  });

  it("does not flag a profile deleted exactly one hour ago", () => {
    const profile = { profileId: "profile-1", deletedAt: "2026-12-27T11:00:00.000Z" };

    expect(isStuckPurge(profile, NOW_MS)).toBe(false);
  });

  it("does not flag a recently deleted profile", () => {
    const profile = { profileId: "profile-1", deletedAt: "2026-12-27T11:30:00.000Z" };

    expect(isStuckPurge(profile, NOW_MS)).toBe(false);
  });

  it("does not flag a purged profile however old the deletion", () => {
    const profile = {
      profileId: "profile-1",
      deletedAt: "2026-12-27T09:00:00.000Z",
      purgedAt: "2026-12-27T09:05:00.000Z",
    };

    expect(isStuckPurge(profile, NOW_MS)).toBe(false);
  });

  it("does not flag a live profile", () => {
    const profile = { profileId: "profile-1" };

    expect(isStuckPurge(profile, NOW_MS)).toBe(false);
  });

  it("selects only the stuck rows from a mixed page", () => {
    const candidates = [
      { profileId: "live" },
      { profileId: "recent", deletedAt: "2026-12-27T11:30:00.000Z" },
      {
        profileId: "purged",
        deletedAt: "2026-12-27T09:00:00.000Z",
        purgedAt: "2026-12-27T09:05:00.000Z",
      },
      { profileId: "stuck-1", deletedAt: "2026-12-27T10:00:00.000Z" },
      { profileId: "stuck-2", deletedAt: "2026-12-27T08:00:00.000Z" },
    ];

    expect(selectStuckPurges(candidates, NOW_MS).map((profile) => profile.profileId)).toEqual([
      "stuck-1",
      "stuck-2",
    ]);
  });
});

describe("stuck purge metric document", () => {
  it("builds an EMF document carrying the stuck count and environment dimension", () => {
    const document = buildStuckPurgeMetricDocument({
      count: 2,
      environment: "qa",
      timestamp: NOW,
    });

    expect(document).toEqual({
      _aws: {
        Timestamp: "2026-12-27T12:00:00.000Z",
        CloudWatchMetrics: [
          {
            Namespace: "Petroglyph/ProfilePurge",
            Dimensions: [["Environment"]],
            Metrics: [{ Name: "StuckPurgeProfiles", Unit: "Count" }],
          },
        ],
      },
      Environment: "qa",
      StuckPurgeProfiles: 2,
    });
  });
});

describe("stuck purge alarm handler", () => {
  it("publishes the count of stuck profiles in the scanned candidates", async () => {
    const publishStuckPurgeCount = vi.fn().mockResolvedValue(undefined);
    const handler = createStuckPurgeAlarmHandler({
      scanPurgeCandidates: () =>
        Promise.resolve([
          { profileId: "stuck", deletedAt: "2026-12-27T09:00:00.000Z" },
          { profileId: "recent", deletedAt: "2026-12-27T11:30:00.000Z" },
          {
            profileId: "purged",
            deletedAt: "2026-12-27T09:00:00.000Z",
            purgedAt: "2026-12-27T09:05:00.000Z",
          },
        ]),
      publishStuckPurgeCount,
      now: () => NOW,
    });

    await handler();

    expect(publishStuckPurgeCount).toHaveBeenCalledWith(1);
  });

  it("publishes zero when no profile is stuck", async () => {
    const publishStuckPurgeCount = vi.fn().mockResolvedValue(undefined);
    const handler = createStuckPurgeAlarmHandler({
      scanPurgeCandidates: () => Promise.resolve([{ profileId: "live" }]),
      publishStuckPurgeCount,
      now: () => NOW,
    });

    await handler();

    expect(publishStuckPurgeCount).toHaveBeenCalledWith(0);
  });

  it("fails the run when publishing the metric fails", async () => {
    const handler = createStuckPurgeAlarmHandler({
      scanPurgeCandidates: () => Promise.resolve([]),
      publishStuckPurgeCount: () => Promise.reject(new Error("log sink unavailable")),
      now: () => NOW,
    });

    await expect(handler()).rejects.toThrow("log sink unavailable");
  });
});
