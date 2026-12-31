import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { CreateTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { createStuckPurgeAlarmHandler } from "./stuck-purge-alarm.js";
import { DynamoDBStuckProfileScanner } from "./stuck-profile-scanner-ddb.js";

const REGION = "eu-west-2";
const CREDENTIALS = { accessKeyId: "test", secretAccessKey: "test" };
const SYNC_PROFILES_TABLE = "petroglyph-sync-profiles-alarm-int";
const NOW = new Date("2026-12-27T12:00:00.000Z");

describe("stuck-purge alarm against LocalStack sync_profiles", () => {
  let container: StartedTestContainer | undefined;
  let documentClient: DynamoDBDocumentClient;
  let scanner: DynamoDBStuckProfileScanner;

  beforeAll(async () => {
    container = await new GenericContainer("localstack/localstack:3.8.1")
      .withExposedPorts(4566)
      .withEnvironment({
        SERVICES: "dynamodb",
        AWS_ACCESS_KEY_ID: CREDENTIALS.accessKeyId,
        AWS_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey,
        AWS_DEFAULT_REGION: REGION,
      })
      .withWaitStrategy(Wait.forLogMessage(/Ready\./))
      .withStartupTimeout(120_000)
      .start();

    const endpoint = `http://localhost:${container.getMappedPort(4566)}`;
    const dynamo = new DynamoDBClient({ region: REGION, endpoint, credentials: CREDENTIALS });

    await dynamo.send(
      new CreateTableCommand({
        TableName: SYNC_PROFILES_TABLE,
        KeySchema: [
          { AttributeName: "userId", KeyType: "HASH" },
          { AttributeName: "profileId", KeyType: "RANGE" },
        ],
        AttributeDefinitions: [
          { AttributeName: "userId", AttributeType: "S" },
          { AttributeName: "profileId", AttributeType: "S" },
        ],
        BillingMode: "PAY_PER_REQUEST",
      }),
    );

    documentClient = DynamoDBDocumentClient.from(dynamo);
    scanner = new DynamoDBStuckProfileScanner({
      client: documentClient,
      tableName: SYNC_PROFILES_TABLE,
    });

    const rows = [
      { userId: "user-1", profileId: "live", name: "Live" },
      {
        userId: "user-1",
        profileId: "recent",
        name: "Recent",
        deletedAt: "2026-12-27T11:30:00.000Z",
      },
      {
        userId: "user-1",
        profileId: "stuck",
        name: "Stuck",
        deletedAt: "2026-12-27T09:00:00.000Z",
      },
      {
        userId: "user-1",
        profileId: "purged",
        name: "Purged",
        deletedAt: "2026-12-27T09:00:00.000Z",
        purgedAt: "2026-12-27T09:05:00.000Z",
      },
    ];
    for (const row of rows) {
      await documentClient.send(new PutCommand({ TableName: SYNC_PROFILES_TABLE, Item: row }));
    }
  }, 180_000);

  afterAll(async () => {
    await container?.stop();
  }, 30_000);

  it("scans only soft-deleted rows with no purgedAt", async () => {
    const candidates = await scanner.scanPurgeCandidates();

    expect(candidates.map((candidate) => candidate.profileId).sort()).toEqual(["recent", "stuck"]);
  }, 30_000);

  it("publishes one stuck profile when the scan sees one deletion older than an hour", async () => {
    const publishStuckPurgeCount = vi.fn().mockResolvedValue(undefined);
    const handler = createStuckPurgeAlarmHandler({
      scanPurgeCandidates: () => scanner.scanPurgeCandidates(),
      publishStuckPurgeCount,
      now: () => NOW,
    });

    await handler();

    expect(publishStuckPurgeCount).toHaveBeenCalledWith(1);
  }, 30_000);
});
