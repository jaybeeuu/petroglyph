import { describe, expect, it } from "vitest";
import { parseStuckPurgeAlarmConfig } from "./stuck-purge-alarm-lambda.js";

describe("stuck purge alarm config", () => {
  it("reads the profiles table and environment from the environment", () => {
    const config = parseStuckPurgeAlarmConfig({
      SYNC_PROFILES_TABLE: "petroglyph-sync-profiles-qa",
      ENVIRONMENT: "qa",
    });

    expect(config).toEqual({
      SYNC_PROFILES_TABLE: "petroglyph-sync-profiles-qa",
      ENVIRONMENT: "qa",
    });
  });

  it("rejects a run with no profiles table", () => {
    expect(() => parseStuckPurgeAlarmConfig({ ENVIRONMENT: "qa" })).toThrow();
  });

  it("rejects a run with no environment", () => {
    expect(() =>
      parseStuckPurgeAlarmConfig({ SYNC_PROFILES_TABLE: "petroglyph-sync-profiles-qa" }),
    ).toThrow();
  });
});
