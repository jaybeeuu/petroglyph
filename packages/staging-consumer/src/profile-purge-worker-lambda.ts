import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { SQSClient } from "@aws-sdk/client-sqs";
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import { getProfile, markProfilePurged } from "@petroglyph/core";
import {
  DynamoDBStagedChangeLog,
  DynamoDBStagedIndexStore,
  S3StagedObjectStore,
} from "@petroglyph/staging-contracts";
import { DynamoDBDeltaCursorPurger } from "./delta-cursor-purge-ddb.js";
import { DynamoDBEventLogPurger } from "./event-log-purge-ddb.js";
import { createProfilePurgeQueue } from "./profile-purge-message.js";
import { purgeStagedStorageForProfile } from "./profile-purge.js";
import {
  createProfilePurgeWorkerHandler,
  type ProfilePurgeWorkerDeps,
} from "./profile-purge-worker.js";

let cachedDocClient: DynamoDBDocumentClient | undefined;
let cachedSqsClient: SQSClient | undefined;

function docClient(): DynamoDBDocumentClient {
  cachedDocClient ??= DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return cachedDocClient;
}

function sqsClient(): SQSClient {
  cachedSqsClient ??= new SQSClient({});
  return cachedSqsClient;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} env var not set`);
  }
  return value;
}

/**
 * Binds the worker to its runtime config. Built once per invocation, so the
 * stores and clients serve the whole batch and missing configuration fails
 * fast at cold start instead of at import. The profile read is `getProfile`,
 * which is strongly consistent, so the worker proves `deletedAt` before the
 * destructive pass.
 */
function createWorkerDependencies(): Pick<
  ProfilePurgeWorkerDeps,
  "readProfile" | "purge" | "sendContinuation" | "markPurged"
> {
  const client = docClient();
  const syncProfilesTable = requiredEnv("SYNC_PROFILES_TABLE");
  const index = new DynamoDBStagedIndexStore({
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
  const queue = createProfilePurgeQueue({
    client: sqsClient(),
    queueUrl: requiredEnv("PROFILE_PURGE_QUEUE_URL"),
  });

  return {
    readProfile: (profile) =>
      getProfile(client, syncProfilesTable, profile.userId, profile.profileId),
    purge: (profile) =>
      purgeStagedStorageForProfile(
        { index, objectStore, stagedChanges, eventLog, deltaCursors },
        profile.profileId,
      ),
    sendContinuation: (profile) => queue.send(profile),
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

/** Profile-purge worker lambda entrypoint: the purge queue's messages. */
export const handler = (event: SQSEvent): Promise<SQSBatchResponse> =>
  createProfilePurgeWorkerHandler(createWorkerDependencies())(event);
