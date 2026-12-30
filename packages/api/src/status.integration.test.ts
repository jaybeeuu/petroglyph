import {
  CreateTableCommand,
  DynamoDBClient,
  type AttributeDefinition,
  type KeySchemaElement,
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { putProfile, type SyncProfile } from "@petroglyph/core";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { resetKeyCache } from "./jwt.js";

const REGION = "eu-west-2";
const CREDENTIALS = { accessKeyId: "test", secretAccessKey: "test" };
const TOKEN_VAULTS_TABLE = "petroglyph-token-vaults-status-int";
const SYNC_PROFILES_TABLE = "petroglyph-sync-profiles-status-int";
const USERS_TABLE = "petroglyph-users-status-int";

describe("GET /status against LocalStack DynamoDB", () => {
  let container: StartedTestContainer | undefined;
  let dynamo: DynamoDBDocumentClient;
  let privateKey: CryptoKey;

  beforeAll(async () => {
    container = await new GenericContainer("localstack/localstack:3.8.1")
      .withExposedPorts(4566)
      .withEnvironment({
        SERVICES: "dynamodb",
        AWS_ACCESS_KEY_ID: "test",
        AWS_SECRET_ACCESS_KEY: "test",
        AWS_DEFAULT_REGION: REGION,
      })
      .withWaitStrategy(Wait.forLogMessage(/Ready\./))
      .withStartupTimeout(120_000)
      .start();

    const endpoint = `http://localhost:${container.getMappedPort(4566)}`;
    const client = new DynamoDBClient({ region: REGION, endpoint, credentials: CREDENTIALS });

    await createTable(client, TOKEN_VAULTS_TABLE, [
      { name: "userId", type: "S" },
      { name: "provider", type: "S" },
    ]);
    await createTable(client, SYNC_PROFILES_TABLE, [
      { name: "userId", type: "S" },
      { name: "profileId", type: "S" },
    ]);
    await createTable(client, USERS_TABLE, [{ name: "userId", type: "S" }]);
    dynamo = DynamoDBDocumentClient.from(client);

    vi.stubEnv("AWS_ENDPOINT_URL_DYNAMODB", endpoint);
    vi.stubEnv("AWS_ACCESS_KEY_ID", CREDENTIALS.accessKeyId);
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", CREDENTIALS.secretAccessKey);
    vi.stubEnv("AWS_REGION", REGION);
    vi.stubEnv("TOKEN_VAULTS_TABLE", TOKEN_VAULTS_TABLE);
    vi.stubEnv("SYNC_PROFILES_TABLE", SYNC_PROFILES_TABLE);
    vi.stubEnv("USERS_TABLE", USERS_TABLE);

    const keyPair = await generateKeyPair("RS256");
    privateKey = keyPair.privateKey as CryptoKey;
    vi.stubEnv("JWT_PUBLIC_KEY", await exportSPKI(keyPair.publicKey));
    resetKeyCache();
  }, 180_000);

  afterAll(async () => {
    await container?.stop();
    vi.unstubAllEnvs();
    resetKeyCache();
  }, 30_000);

  it("answers 410 when the only profile is soft-deleted", async () => {
    const userId = "user-only-deleted";
    await storeConnection(userId);
    await storeProfile(userId, "profile-deleted", { deletedAt: "2026-11-21T00:00:00.000Z" });

    const response = await requestStatus(userId);

    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ error: "This profile has been deleted." });
  }, 30_000);

  it("keeps answering 410 after the deleted profile is purged", async () => {
    const userId = "user-only-purged";
    await storeConnection(userId);
    await storeProfile(userId, "profile-purged", {
      deletedAt: "2026-11-21T00:00:00.000Z",
      purgedAt: "2026-11-21T00:05:00.000Z",
    });

    const response = await requestStatus(userId);

    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ error: "This profile has been deleted." });
  }, 30_000);

  it("reports connected when a live profile remains beside a deleted one", async () => {
    const userId = "user-live-and-deleted";
    await storeConnection(userId);
    await storeProfile(userId, "profile-deleted", { deletedAt: "2026-11-21T00:00:00.000Z" });
    await storeProfile(userId, "profile-live", {});

    const response = await requestStatus(userId);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      oneDrive: { connected: true },
      oneDriveStatus: "connected",
    });
  }, 30_000);

  async function storeConnection(userId: string): Promise<void> {
    await dynamo.send(
      new PutCommand({
        TableName: TOKEN_VAULTS_TABLE,
        Item: {
          userId,
          provider: "onedrive",
          accessToken: "access-token",
          refreshToken: "refresh-token",
          expirySeconds: 1_900_000_000,
          updatedAt: "2026-11-15T00:00:00.000Z",
          reconnectRequired: false,
        },
      }),
    );
  }

  async function storeProfile(
    userId: string,
    profileId: string,
    overrides: Partial<SyncProfile>,
  ): Promise<void> {
    await putProfile(dynamo, SYNC_PROFILES_TABLE, {
      profileId,
      userId,
      name: "My Profile",
      sourceFolderPath: "notes",
      pollingIntervalMinutes: 5,
      enabled: true,
      active: true,
      initialSyncEnabled: true,
      createdAt: "2026-11-15T00:00:00.000Z",
      updatedAt: "2026-11-15T00:00:00.000Z",
      ...overrides,
    });
  }

  async function requestStatus(userId: string): Promise<Response> {
    const token = await new SignJWT({ username: "octocat" })
      .setProtectedHeader({ alg: "RS256" })
      .setSubject(userId)
      .setIssuer("petroglyph-api")
      .setAudience("petroglyph-plugin")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);

    return createApp().request("/status", {
      headers: { Authorization: `Bearer ${token}` },
    });
  }
});

function createTable(
  client: DynamoDBClient,
  tableName: string,
  keys: { name: string; type: "S" }[],
): Promise<void> {
  const [hashKey, rangeKey] = keys;
  if (hashKey === undefined) {
    throw new Error("A table needs a hash key");
  }
  const keySchema: KeySchemaElement[] = [{ AttributeName: hashKey.name, KeyType: "HASH" }];
  const attributeDefinitions: AttributeDefinition[] = [
    { AttributeName: hashKey.name, AttributeType: hashKey.type },
  ];
  if (rangeKey !== undefined) {
    keySchema.push({ AttributeName: rangeKey.name, KeyType: "RANGE" });
    attributeDefinitions.push({
      AttributeName: rangeKey.name,
      AttributeType: rangeKey.type,
    });
  }

  return client
    .send(
      new CreateTableCommand({
        TableName: tableName,
        KeySchema: keySchema,
        AttributeDefinitions: attributeDefinitions,
        BillingMode: "PAY_PER_REQUEST",
      }),
    )
    .then(() => undefined);
}
