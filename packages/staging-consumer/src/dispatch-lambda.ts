import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import {
  DynamoDBStagedChangeLog,
  DynamoDBStagedIndexStore,
  S3StagedObjectStore,
  type LiveProfileGuard,
} from "@petroglyph/staging-contracts";
import { z } from "zod";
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

const profileIdIndexName = "profileId-index";

/** The projected profile attributes the liveness lookup trusts, validated at the edge. */
const profileRowSchema = z.object({
  userId: z.string().min(1),
  profileId: z.string().min(1),
  deletedAt: z.string().min(1).optional(),
});

/** The narrow slice of the document client the profile lookup uses. */
export interface ProfileLookupClient {
  send(command: QueryCommand): Promise<{
    Items?: { [key: string]: unknown }[];
    LastEvaluatedKey?: { [key: string]: unknown };
  }>;
}

/**
 * A live-profile lookup for one invocation. The table is keyed
 * `(userId, profileId)` and a staged event carries only `profileId`, so this
 * queries `profileId-index`, following `LastEvaluatedKey` until the profile's
 * rows are exhausted. Every item is validated before its `deletedAt` decides
 * liveness. Results are cached per profileId for the invocation, so one batch
 * touching the same profile checks once.
 */
export function createFindLiveProfile(
  client: ProfileLookupClient,
  tableName: string,
): (profileId: string) => Promise<LiveProfileGuard | null> {
  const cache = new Map<string, Promise<LiveProfileGuard | null>>();
  const lookup = async (profileId: string): Promise<LiveProfileGuard | null> => {
    const items: z.infer<typeof profileRowSchema>[] = [];
    let exclusiveStartKey: { [key: string]: unknown } | undefined;
    do {
      const result = await client.send(
        new QueryCommand({
          TableName: tableName,
          IndexName: profileIdIndexName,
          KeyConditionExpression: "profileId = :profileId",
          ProjectionExpression: "userId, profileId, deletedAt",
          ExpressionAttributeValues: { ":profileId": profileId },
          ...(exclusiveStartKey === undefined ? {} : { ExclusiveStartKey: exclusiveStartKey }),
        }),
      );
      for (const item of result.Items ?? []) {
        items.push(profileRowSchema.parse(item));
      }
      exclusiveStartKey = result.LastEvaluatedKey;
    } while (exclusiveStartKey !== undefined);

    if (items.length === 0 || items.some((item) => item.deletedAt !== undefined)) {
      return null;
    }
    const live = items[0];
    if (live === undefined) {
      return null;
    }
    return { tableName, userId: live.userId, profileId: live.profileId };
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
    findLiveProfile: createFindLiveProfile(client, requiredEnv("SYNC_PROFILES_TABLE")),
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
