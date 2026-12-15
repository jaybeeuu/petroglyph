import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import {
  DynamoDBStagedChangeLog,
  DynamoDBStagedIndexStore,
  S3StagedObjectStore,
} from "@petroglyph/staging-contracts";
import { createDispatchHandler, type DispatchDependencies } from "./dispatch.js";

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

function stagedRetentionSeconds(): number | undefined {
  const raw = process.env["STAGED_RETENTION_SECONDS"];
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const seconds = Number.parseInt(raw, 10);
  return Number.isNaN(seconds) ? undefined : seconds;
}

/**
 * A live-profile lookup for one invocation. The profile table is keyed
 * `(userId, profileId)` and a staged event carries only `profileId`, so this
 * scans with a projection until the table gains a profileId index. Results are
 * cached per profileId for the invocation, so one batch touching the same
 * profile checks once.
 */
function createIsProfileLive(
  client: DynamoDBDocumentClient,
  tableName: string,
): (profileId: string) => Promise<boolean> {
  const cache = new Map<string, Promise<boolean>>();
  const lookup = async (profileId: string): Promise<boolean> => {
    const result = await client.send(
      new ScanCommand({
        TableName: tableName,
        FilterExpression: "profileId = :profileId",
        ProjectionExpression: "profileId, deletedAt",
        ExpressionAttributeValues: { ":profileId": profileId },
      }),
    );
    const items = result.Items ?? [];
    return items.length > 0 && items.every((item) => item["deletedAt"] === undefined);
  };
  return (profileId) => {
    const cached = cache.get(profileId);
    if (cached !== undefined) {
      return cached;
    }
    const pending = lookup(profileId);
    cache.set(profileId, pending);
    return pending;
  };
}

function createDependencies(): DispatchDependencies {
  const ttlSeconds = stagedRetentionSeconds();
  const client = docClient();
  return {
    index: new DynamoDBStagedIndexStore({
      client,
      tableName: requiredEnv("FILE_RECORDS_TABLE"),
    }),
    changeLog: new DynamoDBStagedChangeLog({
      client: docClient(),
      tableName: requiredEnv("STAGED_CHANGES_TABLE"),
    }),
    objectStore: new S3StagedObjectStore({
      bucket: requiredEnv("STAGED_PDFS_BUCKET"),
      region: process.env["AWS_REGION"] ?? "eu-west-2",
    }),
    isProfileLive: createIsProfileLive(client, requiredEnv("SYNC_PROFILES_TABLE")),
    ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
  };
}

/**
 * 6.5.2.3 dispatch lambda entrypoint: the composition root that binds the
 * handler to its runtime config. Dependencies are built per invocation so
 * missing configuration fails fast at cold start.
 */
export const handler = (event: SQSEvent): Promise<SQSBatchResponse> =>
  createDispatchHandler(createDependencies())(event);
