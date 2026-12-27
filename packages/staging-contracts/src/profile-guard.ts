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
 * This copy is intentional: `@petroglyph/core` holds the same condition for
 * profile writes, and the two packages are independent so neither imports the
 * other. Keep the two strings in sync.
 */
export const LIVE_PROFILE_CONDITION =
  "attribute_exists(userId) AND attribute_not_exists(deletedAt)";

/** The cancellation code DynamoDB reports for a failed transaction condition. */
export const CONDITIONAL_CHECK_FAILED = "ConditionalCheckFailed";

/**
 * The cancellation code DynamoDB reported for the transaction item at `index`,
 * or undefined when the error is not a transaction cancellation.
 */
export function transactionCancellationCode(error: unknown, index: number): string | undefined {
  if (!(error instanceof Error) || error.name !== "TransactionCanceledException") {
    return undefined;
  }
  const reasons = (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
  return reasons?.[index]?.Code;
}
