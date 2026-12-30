import {
  CreateTableCommand,
  DynamoDBClient,
  type AttributeDefinition,
  type KeySchemaElement,
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { resetKeyCache } from "./jwt.js";

const REGION = "eu-west-2";
const CREDENTIALS = { accessKeyId: "test", secretAccessKey: "test" };
const SYNC_PROFILES_TABLE = "petroglyph-sync-profiles-reset-int";
const FILE_RECORDS_TABLE = "petroglyph-file-records-reset-int";
const DELTA_CURSOR_TABLE = "petroglyph-delta-tokens-reset-int";

describe("sync reset against LocalStack DynamoDB", () => {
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

    await createTable(client, SYNC_PROFILES_TABLE, "userId", "profileId");
    await createTable(client, FILE_RECORDS_TABLE, "profileId", "fileId");
    await createTable(client, DELTA_CURSOR_TABLE, "profileId");
    dynamo = DynamoDBDocumentClient.from(client);

    vi.stubEnv("AWS_ENDPOINT_URL_DYNAMODB", endpoint);
    vi.stubEnv("AWS_ACCESS_KEY_ID", CREDENTIALS.accessKeyId);
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", CREDENTIALS.secretAccessKey);
    vi.stubEnv("AWS_REGION", REGION);
    vi.stubEnv("SYNC_PROFILES_TABLE", SYNC_PROFILES_TABLE);
    vi.stubEnv("FILE_RECORDS_TABLE", FILE_RECORDS_TABLE);
    vi.stubEnv("DELTA_CURSOR_TABLE", DELTA_CURSOR_TABLE);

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

  it("resets only the named owned profile's delta cursor and file records", async () => {
    const userId = "user-scope";
    await putStoredProfile(userId, "profile-reset-target");
    await putStoredProfile(userId, "profile-reset-sibling");
    await putDeltaCursor("profile-reset-target");
    await putDeltaCursor("profile-reset-sibling");
    await putFileRecord("profile-reset-target", "file-a");
    await putFileRecord("profile-reset-target", "file-b");
    await putFileRecord("profile-reset-sibling", "file-c");

    const response = await request("profile-reset-target", userId);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(await getRow(DELTA_CURSOR_TABLE, { profileId: "profile-reset-target" })).toBeUndefined();
    expect(await getRow(DELTA_CURSOR_TABLE, { profileId: "profile-reset-sibling" })).toBeDefined();
    expect(await listProfileFileRecords("profile-reset-target")).toEqual([]);
    expect(await listProfileFileRecords("profile-reset-sibling")).toHaveLength(1);
  }, 30_000);

  it("returns 404 for an unknown profile and deletes nothing", async () => {
    const userId = "user-unknown";
    await putDeltaCursor("profile-unknown");
    await putFileRecord("profile-unknown", "file-a");

    const response = await request("profile-unknown", userId);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Profile not found" });
    expect(await getRow(DELTA_CURSOR_TABLE, { profileId: "profile-unknown" })).toBeDefined();
    expect(await listProfileFileRecords("profile-unknown")).toHaveLength(1);
  }, 30_000);

  it("returns 404 for another user's profile and deletes nothing", async () => {
    await putStoredProfile("user-owner", "profile-other-owner");
    await putDeltaCursor("profile-other-owner");
    await putFileRecord("profile-other-owner", "file-a");

    const response = await request("profile-other-owner", "user-intruder");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Profile not found" });
    expect(await getRow(DELTA_CURSOR_TABLE, { profileId: "profile-other-owner" })).toBeDefined();
    expect(await listProfileFileRecords("profile-other-owner")).toHaveLength(1);
  }, 30_000);

  it("returns 410 for a soft-deleted profile and deletes nothing", async () => {
    const userId = "user-deleted";
    await putStoredProfile(userId, "profile-deleted", {
      deletedAt: "2026-11-20T00:00:00.000Z",
    });
    await putDeltaCursor("profile-deleted");
    await putFileRecord("profile-deleted", "file-a");

    const response = await request("profile-deleted", userId);

    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ error: "This profile has been deleted." });
    expect(await getRow(DELTA_CURSOR_TABLE, { profileId: "profile-deleted" })).toBeDefined();
    expect(await listProfileFileRecords("profile-deleted")).toHaveLength(1);
  }, 30_000);

  it("resets a disabled profile", async () => {
    const userId = "user-disabled";
    await putStoredProfile(userId, "profile-disabled", { enabled: false });
    await putDeltaCursor("profile-disabled");
    await putFileRecord("profile-disabled", "file-a");

    const response = await request("profile-disabled", userId);

    expect(response.status).toBe(200);
    expect(await getRow(DELTA_CURSOR_TABLE, { profileId: "profile-disabled" })).toBeUndefined();
    expect(await listProfileFileRecords("profile-disabled")).toEqual([]);
  }, 30_000);

  async function request(profileId: string, userId: string): Promise<Response> {
    const token = await new SignJWT({ username: "octocat" })
      .setProtectedHeader({ alg: "RS256" })
      .setSubject(userId)
      .setIssuer("petroglyph-api")
      .setAudience("petroglyph-plugin")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);

    return createApp().request(`/profiles/${profileId}/sync/reset`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  async function putStoredProfile(
    userId: string,
    profileId: string,
    overrides: { [attribute: string]: unknown } = {},
  ): Promise<void> {
    await dynamo.send(
      new PutCommand({
        TableName: SYNC_PROFILES_TABLE,
        Item: {
          userId,
          profileId,
          name: "A profile",
          sourceFolderPath: "Notes",
          pollingIntervalMinutes: 5,
          enabled: true,
          createdAt: "2024-01-01T00:00:00.000Z",
          updatedAt: "2024-01-01T00:00:00.000Z",
          ...overrides,
        },
      }),
    );
  }

  async function putDeltaCursor(profileId: string): Promise<void> {
    await dynamo.send(
      new PutCommand({
        TableName: DELTA_CURSOR_TABLE,
        Item: { profileId, deltaLink: "https://example.test/delta" },
      }),
    );
  }

  async function putFileRecord(profileId: string, fileId: string): Promise<void> {
    await dynamo.send(
      new PutCommand({
        TableName: FILE_RECORDS_TABLE,
        Item: { profileId, fileId },
      }),
    );
  }

  async function getRow(
    tableName: string,
    key: { [attribute: string]: unknown },
  ): Promise<{ [attribute: string]: unknown } | undefined> {
    const result = await dynamo.send(new GetCommand({ TableName: tableName, Key: key }));
    return result.Item;
  }

  async function listProfileFileRecords(profileId: string): Promise<unknown[]> {
    const result = await dynamo.send(
      new GetCommand({
        TableName: FILE_RECORDS_TABLE,
        Key: { profileId, fileId: "file-a" },
      }),
    );
    const second = await dynamo.send(
      new GetCommand({
        TableName: FILE_RECORDS_TABLE,
        Key: { profileId, fileId: "file-b" },
      }),
    );
    const third = await dynamo.send(
      new GetCommand({
        TableName: FILE_RECORDS_TABLE,
        Key: { profileId, fileId: "file-c" },
      }),
    );
    return [result.Item, second.Item, third.Item].filter((item) => item !== undefined);
  }
});

function createTable(
  client: DynamoDBClient,
  tableName: string,
  hashKey: string,
  rangeKey?: string,
): Promise<void> {
  const keySchema: KeySchemaElement[] = [{ AttributeName: hashKey, KeyType: "HASH" }];
  const attributeDefinitions: AttributeDefinition[] = [
    { AttributeName: hashKey, AttributeType: "S" },
  ];
  if (rangeKey !== undefined) {
    keySchema.push({ AttributeName: rangeKey, KeyType: "RANGE" });
    attributeDefinitions.push({ AttributeName: rangeKey, AttributeType: "S" });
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
