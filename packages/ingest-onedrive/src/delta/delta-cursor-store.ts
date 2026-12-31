import type { LiveProfileGuard } from "@petroglyph/staging-contracts";

/**
 * One profile's read position in the Graph delta: the change token its walk
 * resumes from. A cursor is the position of the walk that advanced it, so it
 * belongs to the profile that walked — one row per profileId, never shared
 * across a connection (decision 8, `.agent-cortex/designs/profile-flows`).
 */
export interface DeltaCursor {
  /** Opaque — the delta URL verbatim; never re-encoded, never re-appended. */
  deltaLink: string;
  updatedAt: string;
}

/**
 * Change-token storage per PROFILE. The walk reads one row and writes it back
 * only at a terminal deltaLink, after every page is handed to the event log;
 * a deferred walk leaves the row untouched. Walk serialization per profile
 * makes CAS unnecessary here (petroglyph-n20i.10 makes the commit conditional).
 */
export interface DeltaCursorStore {
  read(profileId: string): Promise<DeltaCursor | null>;
  /** Writes only while `guard`'s profile row is still live when a guard is given. */
  write(profileId: string, cursor: DeltaCursor, guard?: LiveProfileGuard): Promise<void>;
  /** Clears only while `guard`'s profile row is still live when a guard is given. */
  clear(profileId: string, guard?: LiveProfileGuard): Promise<void>;
}
