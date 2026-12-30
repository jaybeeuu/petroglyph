import {
  CreateTableCommand,
  DynamoDBClient,
  type AttributeDefinition,
  type KeySchemaElement,
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { putProfile, updateProfile } from "@petroglyph/core";
import type { SyncProfile } from "@petroglyph/core";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { resetKeyCache } from "./jwt.js";

const REGION = "eu-west-2";
const CREDENTIALS = { accessKeyId: "test", secretAccessKey: "test" };
const SYNC_PROFILES_TABLE = "petroglyph-sync-profiles-crud-int";
const FILE_RECORDS_TABLE = "petroglyph-file-records-crud-int";
const USER_ID = "user-42";

/** A profile row as DynamoDB stores it, including attributes outside the domain schema. */
interface StoredProfile {
  [attribute: string]: unknown;
}

describe("profiles CRUD against LocalStack DynamoDB", () => {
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
    dynamo = DynamoDBDocumentClient.from(client);

    // The handlers compose their own document client from the environment, so
    // these redirect it at LocalStack before the first request is served.
    vi.stubEnv("AWS_ENDPOINT_URL_DYNAMODB", endpoint);
    vi.stubEnv("AWS_ACCESS_KEY_ID", CREDENTIALS.accessKeyId);
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", CREDENTIALS.secretAccessKey);
    vi.stubEnv("AWS_REGION", REGION);
    vi.stubEnv("SYNC_PROFILES_TABLE", SYNC_PROFILES_TABLE);
    vi.stubEnv("FILE_RECORDS_TABLE", FILE_RECORDS_TABLE);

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

  it("sets the attribute the request names and leaves the rest of the row alone", async () => {
    const userId = "user-rename";
    // `retainedFlag` and `retainedText` are outside the profile schema, so they
    // stand in for any attribute a writer does not know about.
    await putStoredProfile(
      {
        profileId: "profile-rename",
        name: "Old Name",
        retainedFlag: true,
        retainedText: "kept across the update",
      },
      userId,
    );

    const response = await request("PUT", "/profiles/profile-rename", { name: "New Name" }, userId);

    expect(response.status).toBe(200);
    const stored = await readStoredProfile("profile-rename", userId);
    expect(stored).toMatchObject({
      name: "New Name",
      retainedFlag: true,
      retainedText: "kept across the update",
    });
  }, 30_000);

  it("keeps an out-of-schema attribute when a profile is activated", async () => {
    const userId = "user-activate";
    await putStoredProfile(
      { profileId: "profile-activate", active: false, retainedFlag: true },
      userId,
    );

    const response = await request("PUT", "/profiles/profile-activate", { active: true }, userId);

    expect(response.status).toBe(200);
    const stored = await readStoredProfile("profile-activate", userId);
    expect(stored["active"]).toBe(true);
    expect(stored["retainedFlag"]).toBe(true);
  }, 30_000);

  it("creates a profile with every attribute a new profile needs", async () => {
    const newUserId = "user-without-profiles";

    const response = await request(
      "POST",
      "/profiles",
      { name: "Created", sourceFolderPath: "/Notes" },
      newUserId,
    );

    expect(response.status).toBe(201);
    const created = (await response.json()) as { profileId: string };
    const stored = await readStoredProfile(created.profileId, newUserId);
    expect(stored).toMatchObject({
      userId: newUserId,
      name: "Created",
      sourceFolderPath: "Notes",
      pollingIntervalMinutes: 5,
      enabled: true,
      active: true,
      initialSyncEnabled: true,
    });
    // The destination is the plugin's own state, so the row carries none.
    expect(stored).not.toHaveProperty("destinationVaultPath");
    expect(stored["createdAt"]).toEqual(expect.any(String));
  }, 30_000);

  it("promotes the newest remaining profile without clearing an out-of-schema attribute", async () => {
    const userId = "user-delete";
    await putStoredProfile(
      { profileId: "profile-active", active: true, createdAt: "2024-01-01T00:00:00.000Z" },
      userId,
    );
    await putStoredProfile(
      {
        profileId: "profile-newest",
        active: false,
        createdAt: "2024-06-01T00:00:00.000Z",
        retainedFlag: true,
      },
      userId,
    );

    const response = await request("DELETE", "/profiles/profile-active", undefined, userId);

    expect(response.status).toBe(200);
    const promoted = await readStoredProfile("profile-newest", userId);
    expect(promoted["active"]).toBe(true);
    expect(promoted["retainedFlag"]).toBe(true);
  }, 30_000);

  it("sets deletedAt and keeps the row instead of removing it", async () => {
    const userId = "user-soft-delete";
    await putStoredProfile({ profileId: "profile-soft" }, userId);

    const response = await request("DELETE", "/profiles/profile-soft", undefined, userId);

    expect(response.status).toBe(200);
    const stored = await findStoredProfile("profile-soft", userId);
    expect(stored).not.toBeNull();
    expect(stored?.["deletedAt"]).toEqual(expect.any(String));
  }, 30_000);

  it("answers a repeat delete with 200 and keeps the first deletedAt", async () => {
    const userId = "user-repeat-delete";
    // A second write would stamp the present, so the seeded value can only
    // survive a delete that leaves an already-deleted row alone.
    await putStoredProfile(
      { profileId: "profile-repeat", deletedAt: "2024-03-03T00:00:00.000Z" },
      userId,
    );

    const response = await request("DELETE", "/profiles/profile-repeat", undefined, userId);

    expect(response.status).toBe(200);
    expect((await readStoredProfile("profile-repeat", userId))["deletedAt"]).toBe(
      "2024-03-03T00:00:00.000Z",
    );
  }, 30_000);

  it("keeps a deleted profile out of the list but readable by id", async () => {
    const userId = "user-reader-guard";
    await putStoredProfile(
      { profileId: "profile-deleted", deletedAt: "2024-05-05T00:00:00.000Z" },
      userId,
    );
    await putStoredProfile({ profileId: "profile-live" }, userId);

    const listResponse = await request("GET", "/profiles", undefined, userId);
    const readResponse = await request("GET", "/profiles/profile-deleted", undefined, userId);

    const listed = (await listResponse.json()) as { profileId: string }[];
    expect(listed.map((profile) => profile.profileId)).toStrictEqual(["profile-live"]);
    expect(readResponse.status).toBe(200);
    expect(await readResponse.json()).toMatchObject({
      profileId: "profile-deleted",
      deletedAt: "2024-05-05T00:00:00.000Z",
    });
  }, 30_000);

  it("refuses a mutation on a deleted profile and leaves its attributes alone", async () => {
    const userId = "user-frozen";
    await putStoredProfile(
      { profileId: "profile-frozen", name: "Before", deletedAt: "2024-04-04T00:00:00.000Z" },
      userId,
    );

    const response = await request("PUT", "/profiles/profile-frozen", { name: "After" }, userId);

    expect(response.status).toBe(410);
    expect(await readStoredProfile("profile-frozen", userId)).toMatchObject({
      name: "Before",
      deletedAt: "2024-04-04T00:00:00.000Z",
    });
  }, 30_000);

  it("answers a flat 410 for a deleted active profile asked to deactivate", async () => {
    const userId = "user-deleted-active-put";
    await putStoredProfile(
      {
        profileId: "profile-deleted-active",
        active: true,
        deletedAt: "2024-04-04T00:00:00.000Z",
      },
      userId,
    );

    const response = await request(
      "PUT",
      "/profiles/profile-deleted-active",
      { active: false },
      userId,
    );

    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ error: "This profile has been deleted." });
    expect(await readStoredProfile("profile-deleted-active", userId)).toMatchObject({
      active: true,
      deletedAt: "2024-04-04T00:00:00.000Z",
    });
  }, 30_000);

  it("refuses to deactivate a live active profile with 409", async () => {
    const userId = "user-live-active-put";
    await putStoredProfile({ profileId: "profile-live-active", active: true }, userId);

    const response = await request(
      "PUT",
      "/profiles/profile-live-active",
      { active: false },
      userId,
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Cannot deactivate the active profile; activate another profile instead",
    });
    expect(await readStoredProfile("profile-live-active", userId)).toMatchObject({ active: true });
  }, 30_000);

  it("converges a retried delete after a partial failure without rewriting deletedAt", async () => {
    const userId = "user-partial-delete";
    await putStoredProfile(
      {
        profileId: "profile-partial",
        active: true,
        deletedAt: "2024-03-03T00:00:00.000Z",
      },
      userId,
    );
    await putStoredProfile(
      {
        profileId: "profile-other",
        active: false,
        createdAt: "2024-06-01T00:00:00.000Z",
      },
      userId,
    );
    await dynamo.send(
      new PutCommand({
        TableName: FILE_RECORDS_TABLE,
        Item: { profileId: "profile-partial", fileId: "file-left-behind" },
      }),
    );

    const response = await request("DELETE", "/profiles/profile-partial", undefined, userId);

    expect(response.status).toBe(200);
    expect(await readStoredProfile("profile-partial", userId)).toMatchObject({
      deletedAt: "2024-03-03T00:00:00.000Z",
    });
    expect(await readStoredProfile("profile-other", userId)).toMatchObject({ active: true });
    const leftover = await dynamo.send(
      new GetCommand({
        TableName: FILE_RECORDS_TABLE,
        Key: { profileId: "profile-partial", fileId: "file-left-behind" },
      }),
    );
    expect(leftover.Item).toBeUndefined();
  }, 30_000);

  it("rejects a direct update of a soft-deleted row without changing it", async () => {
    const userId = "user-deleted-direct";
    await putStoredProfile(
      {
        profileId: "profile-deleted-direct",
        name: "Before",
        deletedAt: "2024-04-04T00:00:00.000Z",
      },
      userId,
    );

    await expect(
      updateProfile(dynamo, SYNC_PROFILES_TABLE, userId, "profile-deleted-direct", {
        name: "After",
      }),
    ).rejects.toMatchObject({ name: "ConditionalCheckFailedException" });
    expect(await readStoredProfile("profile-deleted-direct", userId)).toMatchObject({
      name: "Before",
      deletedAt: "2024-04-04T00:00:00.000Z",
    });
  }, 30_000);

  it("refuses a profile update when the row is not there instead of writing a partial row", async () => {
    const userId = "user-missing-row";

    await expect(
      updateProfile(dynamo, SYNC_PROFILES_TABLE, userId, "profile-absent", {
        name: "Never stored",
      }),
    ).rejects.toMatchObject({ name: "ConditionalCheckFailedException" });

    expect(await findStoredProfile("profile-absent", userId)).toBeNull();
  }, 30_000);

  it("creates a profile row that does not exist yet", async () => {
    const profile: SyncProfile = {
      profileId: "profile-put",
      userId: "user-put",
      name: "Put directly",
      sourceFolderPath: "Notes",
      pollingIntervalMinutes: 5,
      enabled: true,
      active: true,
      initialSyncEnabled: true,
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
    };

    await putProfile(dynamo, SYNC_PROFILES_TABLE, profile);

    expect(await findStoredProfile("profile-put", "user-put")).toEqual(profile);
  }, 30_000);

  async function request(
    method: string,
    path: string,
    body?: unknown,
    userId = USER_ID,
  ): Promise<Response> {
    const token = await makeToken(userId);
    return createApp().request(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }

  /** Writes a stored profile row, with the schema fields a reader needs. */
  async function putStoredProfile(
    overrides: StoredProfile & { profileId: string },
    userId = USER_ID,
  ): Promise<void> {
    await dynamo.send(
      new PutCommand({
        TableName: SYNC_PROFILES_TABLE,
        Item: {
          userId,
          name: "A profile",
          sourceFolderPath: "Notes",
          pollingIntervalMinutes: 5,
          enabled: true,
          active: true,
          initialSyncEnabled: true,
          createdAt: "2024-01-01T00:00:00.000Z",
          updatedAt: "2024-01-01T00:00:00.000Z",
          ...overrides,
        },
      }),
    );
  }

  async function readStoredProfile(profileId: string, userId = USER_ID): Promise<StoredProfile> {
    const item = await findStoredProfile(profileId, userId);
    if (item === null) {
      throw new Error(`No stored profile ${profileId}`);
    }
    return item;
  }

  async function findStoredProfile(
    profileId: string,
    userId = USER_ID,
  ): Promise<StoredProfile | null> {
    const result = await dynamo.send(
      new GetCommand({
        TableName: SYNC_PROFILES_TABLE,
        Key: { userId, profileId },
      }),
    );
    return result.Item ?? null;
  }

  async function makeToken(userId: string): Promise<string> {
    return new SignJWT({ username: "octocat" })
      .setProtectedHeader({ alg: "RS256" })
      .setSubject(userId)
      .setIssuer("petroglyph-api")
      .setAudience("petroglyph-plugin")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);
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
