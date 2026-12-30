import type { LiveProfileGuard } from "@petroglyph/staging-contracts";

export type ProfileLivenessCheck = (guard: LiveProfileGuard) => Promise<boolean>;

/**
 * True when no guard or no liveness check is configured; otherwise asks the
 * strong-read check whether the guarded profile row is still live.
 */
export async function isLiveProfile(
  guard: LiveProfileGuard | undefined,
  check: ProfileLivenessCheck | undefined,
): Promise<boolean> {
  if (guard === undefined || check === undefined) {
    return true;
  }
  return check(guard);
}
