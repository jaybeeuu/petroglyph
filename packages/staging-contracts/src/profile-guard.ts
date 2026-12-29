export { CONDITIONAL_CHECK_FAILED, transactionCancellationCode } from "@petroglyph/events";

/**
 * A guarded write carries the key of the profile row it must still find live.
 * DynamoDB checks the condition in the same transaction as the write, so a soft
 * delete that commits first rejects the write instead of leaving a row behind
 * a completed purge.
 */
export interface LiveProfileGuard {
  readonly tableName: string;
  readonly userId: string;
  readonly profileId: string;
}

/**
 * The condition a live profile row satisfies; a deleted or missing row does not.
 *
 * `@petroglyph/core` holds the same condition for profile writes. That copy is
 * intentional: the two packages do not depend on each other, so keep the two
 * strings in sync. Other packages receive a condition-check descriptor built
 * from this constant instead of copying it.
 */
export const LIVE_PROFILE_CONDITION =
  "attribute_exists(userId) AND attribute_not_exists(deletedAt)";
