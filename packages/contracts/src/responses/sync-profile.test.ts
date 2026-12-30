import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { syncProfileResponseSchema } from "./sync-profile.js";

type SyncProfileResponse = z.infer<typeof syncProfileResponseSchema>;

function createProfile(overrides: Partial<SyncProfileResponse> = {}): SyncProfileResponse {
  return {
    profileId: "profile-1",
    userId: "user-42",
    name: "My Profile",
    sourceFolderPath: "source",
    pollingIntervalMinutes: 5,
    enabled: true,
    active: true,
    initialSyncEnabled: true,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("syncProfileResponseSchema", () => {
  it("accepts a purged profile carrying deletedAt and purgedAt", () => {
    const profile = createProfile({
      deletedAt: "2024-03-03T00:00:00.000Z",
      purgedAt: "2024-03-03T01:00:00.000Z",
    });

    expect(syncProfileResponseSchema.parse(profile)).toEqual(profile);
  });

  it("accepts a live profile without deletedAt or purgedAt", () => {
    const profile = createProfile();

    expect(syncProfileResponseSchema.parse(profile)).toEqual(profile);
  });

  it("accepts a soft-deleted profile without purgedAt", () => {
    const profile = createProfile({ deletedAt: "2024-03-03T00:00:00.000Z" });

    expect(syncProfileResponseSchema.parse(profile)).toEqual(profile);
  });
});
