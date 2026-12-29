import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import {
  buildStuckPurgeMetricDocument,
  createStuckPurgeAlarmHandler,
  type StuckPurgeAlarmHandlerDeps,
} from "./stuck-purge-alarm.js";
import { DynamoDBStuckProfileScanner } from "./stuck-profile-scanner-ddb.js";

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
