import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import {
  buildStuckPurgeMetricDocument,
  createStuckPurgeAlarmHandler,
  profilePurgeStateSchema,
  type ProfilePurgeState,
  type StuckPurgeAlarmHandlerDeps,
} from "./stuck-purge-alarm.js";

const configSchema = z.object({
  SYNC_PROFILES_TABLE: z.string().min(1),
  ENVIRONMENT: z.string().min(1),
});

export type StuckPurgeAlarmConfig = z.infer<typeof configSchema>;

/** Validates the function's environment configuration at the invocation edge. */
export function parseStuckPurgeAlarmConfig(env: NodeJS.ProcessEnv): StuckPurgeAlarmConfig {
  return configSchema.parse({
    SYNC_PROFILES_TABLE: env["SYNC_PROFILES_TABLE"],
    ENVIRONMENT: env["ENVIRONMENT"],
  });
}

/**
 * Reads every soft-deleted profile with no `purgedAt` from `sync_profiles`.
 *
 * The table has no index on `deletedAt`, so this is a full scan: the server
 * filters the rows after reading them, and the hourly cost grows with the number
 * of profile rows. The scan is eventually consistent, so a row written moments
 * before a sweep can wait until the next one; the alarm is hourly, so that lag
 * is acceptable. If the table grows large, a sparse GSI over unpurged deletions
 * is the replacement.
 */
export class DynamoDBStuckProfileScanner {
  readonly #client: DynamoDBDocumentClient;
  readonly #tableName: string;

  constructor(options: { client: DynamoDBDocumentClient; tableName: string }) {
    this.#client = options.client;
    this.#tableName = options.tableName;
  }

  async scanPurgeCandidates(): Promise<ProfilePurgeState[]> {
    const candidates: ProfilePurgeState[] = [];
    let exclusiveStartKey: { [key: string]: unknown } | undefined;

    do {
      const result = await this.#client.send(
        new ScanCommand({
          TableName: this.#tableName,
          FilterExpression: "attribute_exists(#deletedAt) AND attribute_not_exists(#purgedAt)",
          ProjectionExpression: "#profileId, #deletedAt, #purgedAt",
          ExpressionAttributeNames: {
            "#profileId": "profileId",
            "#deletedAt": "deletedAt",
            "#purgedAt": "purgedAt",
          },
          ...(exclusiveStartKey === undefined ? {} : { ExclusiveStartKey: exclusiveStartKey }),
        }),
      );
      for (const item of result.Items ?? []) {
        candidates.push(profilePurgeStateSchema.parse(item));
      }
      exclusiveStartKey = result.LastEvaluatedKey;
    } while (exclusiveStartKey !== undefined);

    return candidates;
  }
}

let cachedDocClient: DynamoDBDocumentClient | undefined;

function docClient(): DynamoDBDocumentClient {
  cachedDocClient ??= DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return cachedDocClient;
}

function publishStuckPurgeCount(count: number, environment: string): Promise<void> {
  const document = buildStuckPurgeMetricDocument({
    count,
    environment,
    timestamp: new Date(),
  });
  console.log(JSON.stringify(document));
  return Promise.resolve();
}

function createStuckPurgeAlarmDependencies(): StuckPurgeAlarmHandlerDeps {
  const config = parseStuckPurgeAlarmConfig(process.env);
  const scanner = new DynamoDBStuckProfileScanner({
    client: docClient(),
    tableName: config.SYNC_PROFILES_TABLE,
  });

  return {
    scanPurgeCandidates: () => scanner.scanPurgeCandidates(),
    publishStuckPurgeCount: (count) => publishStuckPurgeCount(count, config.ENVIRONMENT),
  };
}

/** Stuck-purge alarm lambda entrypoint: scheduled EventBridge tick. */
export const handler = (): Promise<void> =>
  createStuckPurgeAlarmHandler(createStuckPurgeAlarmDependencies())();
