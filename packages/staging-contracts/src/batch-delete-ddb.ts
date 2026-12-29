import { BatchWriteCommand, type BatchWriteCommandInput } from "@aws-sdk/lib-dynamodb";

/** DynamoDB accepts at most 25 write requests in one BatchWriteItem call. */
export const DYNAMODB_BATCH_WRITE_LIMIT = 25;

const DEFAULT_UNPROCESSED_RETRY_ATTEMPTS = 10;
const DEFAULT_RETRY_DELAY_MS = 20;

/** One DynamoDB primary key to delete. */
export type DynamoDBKey = { readonly [attribute: string]: unknown };

type RequestItems = NonNullable<BatchWriteCommandInput["RequestItems"]>;

/** The narrow slice of the document client a batch delete needs. */
export interface DynamoDBBatchWriteClient {
  send(command: BatchWriteCommand): Promise<{
    UnprocessedItems?: RequestItems | undefined;
  }>;
}

export interface BatchDeleteOptions {
  /** Maximum number of BatchWriteItem calls per chunk before giving up. */
  maxUnprocessedAttempts?: number;
  retryDelayMs?: number;
  /** Injection point for tests; defaults to a real timer. */
  delay?: (milliseconds: number) => Promise<void>;
}

function chunk<Item>(items: readonly Item[], size: number): Item[][] {
  const chunks: Item[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

/**
 * Deletes keys in batches of at most 25, retrying the `UnprocessedItems`
 * response until DynamoDB reports none left. A chunk that still reports
 * unprocessed items after the configured attempts throws so the caller's
 * pass fails and retries rather than silently reporting completion.
 */
export async function batchDeleteItems(
  client: DynamoDBBatchWriteClient,
  tableName: string,
  keys: readonly DynamoDBKey[],
  options: BatchDeleteOptions = {},
): Promise<void> {
  const maxAttempts = options.maxUnprocessedAttempts ?? DEFAULT_UNPROCESSED_RETRY_ATTEMPTS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const delay =
    options.delay ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, milliseconds);
      }));

  for (const batch of chunk(keys, DYNAMODB_BATCH_WRITE_LIMIT)) {
    let requestItems: RequestItems = {
      [tableName]: batch.map((key) => ({ DeleteRequest: { Key: key } })),
    };

    for (let attempt = 1; ; attempt += 1) {
      const result = await client.send(new BatchWriteCommand({ RequestItems: requestItems }));
      const unprocessed = result.UnprocessedItems ?? {};
      const remaining = Object.values(unprocessed).flat();
      if (remaining.length === 0) {
        break;
      }
      if (attempt >= maxAttempts) {
        throw new Error(
          `BatchWriteItem left ${String(remaining.length)} unprocessed items after ${String(attempt)} attempts`,
        );
      }
      await delay(retryDelayMs);
      requestItems = unprocessed;
    }
  }
}
