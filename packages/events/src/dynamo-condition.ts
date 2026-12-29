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
