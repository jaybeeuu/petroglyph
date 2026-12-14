/**
 * The legacy default profile's id: one profile per user and provider, derived
 * from the user alone so every reader resolves the same row without a stored
 * pointer. The delta cursor table is keyed by `profileId` alone, so a literal
 * shared id would make every user's default profile collide on one cursor row.
 */
export function defaultProfileIdForUser(userId: string): string {
  return `default:${userId}`;
}
