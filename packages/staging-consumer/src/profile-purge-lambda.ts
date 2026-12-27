import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBBatchResponse, DynamoDBRecord, DynamoDBStreamEvent } from "aws-lambda";
import { markProfilePurged, type ProfilePurgeCompletion } from "@petroglyph/core";
import {
  DynamoDBStagedChangeLog,
  DynamoDBStagedIndexStore,
  S3StagedObjectStore,
} from "@petroglyph/staging-contracts";
import { z } from "zod";
import {
  PURGE_PAGE_SIZE,
  PURGE_ROW_BUDGET,
  purgeStagedStorageForProfile,
  type DeltaCursorPurgeStore,
  type EventLogPurgeStore,
  type PurgeOutcome,
} from "./profile-purge.js";

/**
 * The parts of a profiles-stream image the janitor reads. A stream record is
 * external input, so the image is checked rather than trusted.
 */
const profileImageSchema = z.looseObject({
  userId: z.object({ S: z.string().min(1) }),
  profileId: z.object({ S: z.string().min(1) }),
  deletedAt: z.object({ S: z.string().min(1) }).optional(),
});

const deletedProfileImageSchema = z.looseObject({
  userId: z.object({ S: z.string().min(1) }),
  profileId: z.object({ S: z.string().min(1) }),
  deletedAt: z.object({ S: z.string().min(1) }),
});

/** The event-log key attributes the purge reads before deleting a row. */
const eventLogRowSchema = z.object({
  id: z.string().min(1),
});

/** The profile key a stream record carries. */
export interface ProfileRef {
  readonly userId: string;
  readonly profileId: string;
}

/**
 * The profile of a deletion transition, or undefined for a record that must
 * not start a purge.
 *
 * The transition is `NewImage.deletedAt` present and `OldImage.deletedAt`
 * absent. That excludes a rename or an edit (no deletedAt at all) and a later
 * change to an already-deleted profile (both images carry it), so the purge runs
 * once per deletion, never on a response to some other write. An OldImage that
 * is missing or fails validation is not a proven deletion transition, so this
 * fails closed and returns undefined.
 */
function deletedProfile(record: DynamoDBRecord): ProfileRef | undefined {
  if (record.eventName !== "MODIFY") {
    return undefined;
  }
  const newImage = deletedProfileImageSchema.safeParse(record.dynamodb?.NewImage);
  if (!newImage.success) {
    return undefined;
  }
  const oldImage = profileImageSchema.safeParse(record.dynamodb?.OldImage);
  if (!oldImage.success || oldImage.data.deletedAt !== undefined) {
    return undefined;
  }
  return {
    userId: newImage.data.userId.S,
    profileId: newImage.data.profileId.S,
  };
}

export interface ProfilePurgeHandlerDeps {
  purge: (profile: ProfileRef) => Promise<PurgeOutcome>;
  markPurged: (profile: ProfileRef) => Promise<ProfilePurgeCompletion>;
  log?: (message: string) => void;
}

/** The error's name only: an S3 error message can echo the object key. */
function errorLabel(error: unknown): string {
  return error instanceof Error ? error.name : "unknown error";
}

/**
 * The profile-purge lambda: the profiles stream's deletion records in, the
 * profile's change log, event log, delta cursor and staged storage out, then
 * `purgedAt` on the profile row.
 *
 * A record that did not finish — a failed step or an exhausted budget — is
 * reported as a batch item failure, so DynamoDB Streams delivers it again and
 * the purge converges from any point. A record that is not a deletion is
 * skipped silently: the event source mapping filters on the same transition,
 * and this check keeps the handler correct without it.
 */
export function createProfilePurgeHandler(
  deps: ProfilePurgeHandlerDeps,
): (event: DynamoDBStreamEvent) => Promise<DynamoDBBatchResponse> {
  const log = deps.log ?? console.error;

  return async (event) => {
    const batchItemFailures: DynamoDBBatchResponse["batchItemFailures"] = [];

    const reportFailure = (record: DynamoDBRecord): void => {
      const sequenceNumber = record.dynamodb?.SequenceNumber;
      if (sequenceNumber === undefined) {
        log("[profile-purge] record has no sequence number; nothing to redeliver");
        return;
      }
      batchItemFailures.push({ itemIdentifier: sequenceNumber });
    };

    for (const record of event.Records) {
      const profile = deletedProfile(record);
      if (profile === undefined) {
        continue;
      }
      try {
        const outcome = await deps.purge(profile);
        if (outcome.status === "exhausted") {
          log(`[profile-purge] budget exhausted for ${profile.profileId}; handing the record back`);
          reportFailure(record);
          continue;
        }
        await deps.markPurged(profile);
      } catch (error) {
        log(`[profile-purge] failed to purge ${profile.profileId}: ${errorLabel(error)}`);
        reportFailure(record);
      }
    }

    return { batchItemFailures };
  };
}

let cachedDocClient: DynamoDBDocumentClient | undefined;

function docClient(): DynamoDBDocumentClient {
  cachedDocClient ??= DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return cachedDocClient;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} env var not set`);
  }
  return value;
}

/**
 * Deletes a profile's event-log rows by source partition. Each pass reads from
 * the start of the partition, deletes up to the limit, and reports exhausted
 * while a row remains, so the next delivery resumes on what is left.
 */
export class DynamoDBEventLogPurger implements EventLogPurgeStore {
  readonly #client: DynamoDBDocumentClient;
  readonly #tableName: string;

  constructor(options: { client: DynamoDBDocumentClient; tableName: string }) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  async deleteBySource(source: string, options: { limit?: number } = {}): Promise<PurgeOutcome> {
    const limit = options.limit ?? PURGE_ROW_BUDGET;
    let deleted = 0;

    for (;;) {
      const remaining = limit - deleted;
      const pageLimit = remaining <= 0 ? 1 : Math.min(remaining, PURGE_PAGE_SIZE);
      const result = await this.#client.send(
        new QueryCommand({
          TableName: this.#tableName,
          KeyConditionExpression: "#source = :source",
          ExpressionAttributeValues: { ":source": source },
          ProjectionExpression: "#source, #id",
          ExpressionAttributeNames: { "#source": "source", "#id": "id" },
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
        const { id } = eventLogRowSchema.parse(item);
        await this.#client.send(
          new DeleteCommand({
            TableName: this.#tableName,
            Key: { source, id },
          }),
        );
        deleted += 1;
      }
    }
  }
}

/** Deletes the profile's single delta-cursor row; a missing row is success. */
export class DynamoDBDeltaCursorPurger implements DeltaCursorPurgeStore {
  readonly #client: DynamoDBDocumentClient;
  readonly #tableName: string;

  constructor(options: { client: DynamoDBDocumentClient; tableName: string }) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  async delete(profileId: string): Promise<void> {
    await this.#client.send(
      new DeleteCommand({
        TableName: this.#tableName,
        Key: { profileId },
      }),
    );
  }
}

/**
 * Binds the purge to its runtime config. Built once per invocation, so the
 * stores and client serve every record in the batch and missing configuration
 * fails fast at cold start instead of at import.
 */
function createPurgeDependencies(): Pick<ProfilePurgeHandlerDeps, "purge" | "markPurged"> {
  const client = docClient();
  const syncProfilesTable = requiredEnv("SYNC_PROFILES_TABLE");
  const index = new DynamoDBStagedIndexStore({
    // The staged index table, under the env name the dispatch lambda uses.
    client,
    tableName: requiredEnv("FILE_RECORDS_TABLE"),
  });
  const objectStore = new S3StagedObjectStore({
    bucket: requiredEnv("STAGED_PDFS_BUCKET"),
    region: process.env["AWS_REGION"] ?? "eu-west-2",
  });
  const stagedChanges = new DynamoDBStagedChangeLog({
    client,
    tableName: requiredEnv("STAGED_CHANGES_TABLE"),
  });
  const eventLog = new DynamoDBEventLogPurger({
    client,
    tableName: requiredEnv("EVENT_LOG_TABLE"),
  });
  const deltaCursors = new DynamoDBDeltaCursorPurger({
    client,
    tableName: requiredEnv("DELTA_CURSOR_TABLE"),
  });

  return {
    purge: (profile) =>
      purgeStagedStorageForProfile(
        { index, objectStore, stagedChanges, eventLog, deltaCursors },
        profile.profileId,
      ),
    markPurged: (profile) =>
      markProfilePurged(
        client,
        syncProfilesTable,
        profile.userId,
        profile.profileId,
        new Date().toISOString(),
      ),
  };
}

/** Profile-purge lambda entrypoint: the profiles stream's deletion records. */
export const handler = (event: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> =>
  createProfilePurgeHandler(createPurgeDependencies())(event);
