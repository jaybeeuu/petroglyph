import {
  DeleteCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import type { CancellationReason } from "@aws-sdk/client-dynamodb";
import {
  stagedChangeSchema,
  type AppendOutcome,
  type StagedChange,
  type StagedChangeInput,
  type StagedChangeLog,
} from "./change-log.js";

import {
  LIVE_PROFILE_CONDITION,
  transactionCancellationCode,
  type LiveProfileGuard,
} from "./profile-guard.js";

/**
 * Seq keys are zero-padded fixed-width decimals, so the table's lexicographic
 * sort order IS numeric order: "…0002" < "…0010", where the bare strings "2"
 * and "10" would sort the other way round.
 */
const SEQ_WIDTH = 20;
const SEQ_LIMIT = 10 ** SEQ_WIDTH;

/**
 * The two row namespaces that share the profile's partition live outside the
 * log's sort range. "!" (0x21) sorts below every digit, "~" (0x7e) above ":"
 * (0x3a), the ceiling of the digit range — so a feed query never sees them.
 */
const COUNTER_KEY = "!seq";
const CHANGE_MARKER_PREFIX = "~change#";
const SEQ_CEILING = ":";

/** Long enough for any redelivery window; a marker only guards one change id. */
const MARKER_RETENTION_SECONDS = 7 * 24 * 60 * 60;

const DEFAULT_PAGE_SIZE = 100;

/** The narrow slice of DynamoDBDocumentClient the change log uses. */
export interface ChangeLogDocumentClient {
  send(command: QueryCommand | TransactWriteCommand | UpdateCommand | DeleteCommand): Promise<{
    Items?: { [key: string]: unknown }[];
    Attributes?: { [key: string]: unknown };
  }>;
}

/** The outcome of one budgeted pass over a profile's partition. */
export type PartitionPurgeOutcome =
  | { readonly status: "complete" }
  | { readonly status: "exhausted" };

export function seqKeyFor(seq: number): string {
  if (seq <= 0 || seq >= SEQ_LIMIT) {
    throw new Error(`Change log seq ${String(seq)} is out of range`);
  }
  return String(seq).padStart(SEQ_WIDTH, "0");
}

/** The cancellation code DynamoDB reports for a failed condition inside a transaction. */
const CONDITIONAL_CHECK_FAILED = "ConditionalCheckFailed";
const TRANSACTION_CANCELLED = "TransactionCanceledException";

/**
 * A cancellation carrying the marker's `ConditionalCheckFailed` reason: the
 * marker put is the transaction's only conditional write, so that reason means
 * the change is already logged and the outcome is a duplicate.
 *
 * Any other cancellation - a conflict, say - is NOT a duplicate: the append did
 * not land, so the caller must retry it.
 */
function isDuplicateCancellation(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== TRANSACTION_CANCELLED) {
    return false;
  }
  // The SDK types the reasons on its own error class; the name is checked first
  // because the error may come from another copy of the SDK in the graph.
  const reasons =
    (error as { CancellationReasons?: CancellationReason[] }).CancellationReasons ?? [];
  return reasons.some((reason) => reason.Code === CONDITIONAL_CHECK_FAILED);
}

/**
 * A stored row carries the padded key under `seq`; the domain carries a number,
 * so the encoding is undone here and never leaks past this adapter.
 */
function parseChange(item: { [key: string]: unknown }): StagedChange {
  return stagedChangeSchema.parse({ ...item, seq: Number(item["seq"]) });
}

/**
 * DynamoDB-backed change log: one table keyed {profileId, seq}, with two row
 * namespaces in the same partition.
 *
 * `seq` is allocated by an atomic increment of a per-profile counter row, which
 * makes it strictly monotonic — a late or retried change always receives the
 * highest seq and is therefore served, where a `stagedAt + itemId` composite
 * would land behind a cursor that had already moved past that instant.
 *
 * The append commits as ONE transaction: a put of the row under the `seq` the
 * counter just allocated, and a put of a marker keyed on the change id under
 * `ConditionExpression: attribute_not_exists`. Either both land or neither
 * does, so no window exists in which a change is claimed but not yet logged.
 *
 * A cancelled transaction is the duplicate outcome: the marker already exists,
 * because a redelivery of a change that was logged before carries the same id.
 * The redelivered change appends no second row and burns the seq it allocated
 * before the transaction, leaving a gap; readers ask for `seq > cursor`, so
 * gaps are expected. A crash leaves the same kind of gap, and a lost response
 * leaves both items, so the redelivery is recognised as a duplicate rather than
 * appended twice.
 *
 * The class names the transport (DynamoDB); `StagedChangeLog` stays the
 * consumer-facing capability, so callers keep injecting it and tests keep
 * substituting fakes.
 */
export class DynamoDBStagedChangeLog implements StagedChangeLog {
  readonly #client: ChangeLogDocumentClient;
  readonly #tableName: string;

  constructor(options: { client: ChangeLogDocumentClient; tableName: string }) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  async append(change: StagedChangeInput, guard?: LiveProfileGuard): Promise<AppendOutcome> {
    const seq =
      guard === undefined
        ? await this.#nextSeq(change.profileId)
        : await this.#nextGuardedSeq(change.profileId, guard);
    if (seq === "profile-deleted") {
      return { status: "profile-deleted" };
    }
    const guardItems =
      guard === undefined
        ? []
        : [
            {
              ConditionCheck: {
                TableName: guard.tableName,
                Key: { userId: guard.userId, profileId: guard.profileId },
                ConditionExpression: LIVE_PROFILE_CONDITION,
              },
            },
          ];

    try {
      await this.#client.send(
        new TransactWriteCommand({
          TransactItems: [
            ...guardItems,
            {
              Put: {
                TableName: this.#tableName,
                Item: { ...change, seq: seqKeyFor(seq) },
              },
            },
            {
              Put: {
                TableName: this.#tableName,
                Item: {
                  profileId: change.profileId,
                  seq: `${CHANGE_MARKER_PREFIX}${change.changeId}`,
                  changeId: change.changeId,
                  expiresAt: Math.floor(Date.now() / 1000) + MARKER_RETENTION_SECONDS,
                },
                ConditionExpression: "attribute_not_exists(#seq)",
                ExpressionAttributeNames: { "#seq": "seq" },
              },
            },
          ],
        }),
      );
      return { status: "appended" };
    } catch (error) {
      if (
        guard !== undefined &&
        transactionCancellationCode(error, 0) === CONDITIONAL_CHECK_FAILED
      ) {
        return { status: "profile-deleted" };
      }
      if (isDuplicateCancellation(error)) {
        return { status: "duplicate" };
      }
      throw error;
    }
  }

  async read(options: {
    profileId: string;
    after?: number;
    limit?: number;
  }): Promise<StagedChange[]> {
    const result = await this.#client.send(
      new QueryCommand({
        TableName: this.#tableName,
        KeyConditionExpression: "profileId = :profileId AND #seq BETWEEN :from AND :to",
        ExpressionAttributeNames: { "#seq": "seq" },
        ExpressionAttributeValues: {
          ":profileId": options.profileId,
          ":from": seqKeyFor((options.after ?? 0) + 1),
          ":to": SEQ_CEILING,
        },
        ScanIndexForward: true,
        Limit: options.limit ?? DEFAULT_PAGE_SIZE,
      }),
    );
    return (result.Items ?? []).map(parseChange);
  }

  /**
   * Deletes up to `limit` rows from a profile's whole partition — change rows,
   * the `!seq` counter and the `~change#` markers — and reports whether rows
   * remain. Each pass reads from the start of the partition, so deletes already
   * made are never repeated and a later delivery resumes on what is left.
   */
  async purgeProfile(
    profileId: string,
    options: { limit?: number } = {},
  ): Promise<PartitionPurgeOutcome> {
    const limit = options.limit ?? DEFAULT_PAGE_SIZE;
    let deleted = 0;

    for (;;) {
      const remaining = limit - deleted;
      const pageLimit = remaining <= 0 ? 1 : Math.min(remaining, DEFAULT_PAGE_SIZE);
      const result = await this.#client.send(
        new QueryCommand({
          TableName: this.#tableName,
          KeyConditionExpression: "profileId = :profileId",
          ExpressionAttributeValues: { ":profileId": profileId },
          Limit: pageLimit,
        }),
      );
      const items = result.Items ?? [];
      if (items.length === 0) {
        return { status: "complete" };
      }
      if (remaining <= 0) {
        return { status: "exhausted" };
      }
      for (const item of items) {
        const seq = item["seq"];
        if (typeof seq !== "string") {
          throw new Error(`Staged change row for profile ${profileId} has no string seq`);
        }
        await this.#client.send(
          new DeleteCommand({
            TableName: this.#tableName,
            Key: { profileId, seq },
          }),
        );
        deleted += 1;
      }
    }
  }

  /**
   * Allocates the next seq from the profile's counter. This relies on a
   * single-writer-per-profile invariant: two concurrent appenders for one
   * profile can allocate 9 and 10, commit 10 first, and let a reader pass
   * cursor 10 before 9 commits, permanently hiding that change. The log does
   * not serialise appenders; the dispatch path must keep one writer per
   * profile.
   */
  async #nextSeq(profileId: string): Promise<number> {
    const result = await this.#client.send(
      new UpdateCommand({
        TableName: this.#tableName,
        Key: { profileId, seq: COUNTER_KEY },
        UpdateExpression: "ADD #count :one",
        ExpressionAttributeNames: { "#count": "count" },
        ExpressionAttributeValues: { ":one": 1 },
        ReturnValues: "UPDATED_NEW",
      }),
    );
    const seq = Number(result.Attributes?.["count"] ?? Number.NaN);
    if (!Number.isInteger(seq) || seq <= 0) {
      throw new Error(`Change log counter for profile ${profileId} returned no count`);
    }
    return seq;
  }

  /**
   * Allocates a seq only while the profile row is live, so a soft delete that
   * beats dispatch writes no counter row after the purge. A delete that lands
   * between allocation and the log transaction still triggers the purge, which
   * removes the counter the allocation wrote.
   */
  async #nextGuardedSeq(
    profileId: string,
    guard: LiveProfileGuard,
  ): Promise<number | "profile-deleted"> {
    try {
      await this.#client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: guard.tableName,
                Key: { userId: guard.userId, profileId: guard.profileId },
                ConditionExpression: LIVE_PROFILE_CONDITION,
              },
            },
            {
              Update: {
                TableName: this.#tableName,
                Key: { profileId, seq: COUNTER_KEY },
                UpdateExpression: "ADD #count :one",
                ExpressionAttributeNames: { "#count": "count" },
                ExpressionAttributeValues: { ":one": 1 },
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (transactionCancellationCode(error, 0) === CONDITIONAL_CHECK_FAILED) {
        return "profile-deleted";
      }
      throw error;
    }

    const counter = await this.#client.send(
      new QueryCommand({
        TableName: this.#tableName,
        KeyConditionExpression: "profileId = :profileId AND #seq = :counter",
        ExpressionAttributeNames: { "#seq": "seq" },
        ExpressionAttributeValues: { ":profileId": profileId, ":counter": COUNTER_KEY },
        Limit: 1,
      }),
    );
    const seq = Number(counter.Items?.[0]?.["count"] ?? Number.NaN);
    if (!Number.isInteger(seq) || seq <= 0) {
      throw new Error(`Change log counter for profile ${profileId} returned no count`);
    }
    return seq;
  }
}
