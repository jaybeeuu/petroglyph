import { CreateTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { deltaTriggerSchema, type DeltaTrigger } from "@petroglyph/contracts";
import { getProfile } from "@petroglyph/core";
import type { SyncProfile } from "@petroglyph/core";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { resetKeyCache } from "./jwt.js";
import { createSyncTriggerEnqueuer } from "./sync-trigger.js";
import { readConnection, tokenVaultsTableName } from "./token-vault.js";

const REGION = "eu-west-2";
const CREDENTIALS = { accessKeyId: "test", secretAccessKey: "test" };
const ACCOUNT_ID = "000000000000";
const PROFILES_TABLE = "petroglyph-sync-profiles-sync-trigger";

/** One bell as the queue hands it back, parsed by the consumer's own schema. */
interface QueuedBell {
  bell: DeltaTrigger;
  messageGroupId: string | undefined;
}

/** The error envelope `docs/api-conventions.md` specifies. */
interface ErrorEnvelope {
  error: { code: string; message: string };
}

/** The profile row a request names. The fields that decide eligibility and deletion matter here. */
type ProfileRow = Pick<SyncProfile, "userId" | "profileId"> &
  Partial<Pick<SyncProfile, "deletedAt" | "enabled">> & { legacy?: { [key: string]: unknown } };

describe("POST /profiles/{id}/sync-trigger against LocalStack DynamoDB + FIFO SQS", () => {
  let container: StartedTestContainer | undefined;
  let endpoint: string;
  let dynamo: DynamoDBClient;
  let documents: DynamoDBDocumentClient;
  let sqs: SQSClient;
  let queueUrl: string;
  let privateKey: CryptoKey;

  beforeAll(async () => {
    container = await new GenericContainer("localstack/localstack:3.8.1")
      .withExposedPorts(4566)
      .withEnvironment({
        SERVICES: "dynamodb,sqs",
        AWS_ACCESS_KEY_ID: "test",
        AWS_SECRET_ACCESS_KEY: "test",
        AWS_DEFAULT_REGION: REGION,
      })
      .withWaitStrategy(Wait.forLogMessage(/Ready\./))
      .withStartupTimeout(120_000)
      .start();

    endpoint = `http://localhost:${container.getMappedPort(4566)}`;
    dynamo = new DynamoDBClient({ region: REGION, endpoint, credentials: CREDENTIALS });
    documents = DynamoDBDocumentClient.from(dynamo);
    sqs = new SQSClient({ region: REGION, endpoint, credentials: CREDENTIALS });

    await dynamo.send(
      new CreateTableCommand({
        TableName: tokenVaultsTableName(),
        KeySchema: [
          { AttributeName: "userId", KeyType: "HASH" },
          { AttributeName: "provider", KeyType: "RANGE" },
        ],
        AttributeDefinitions: [
          { AttributeName: "userId", AttributeType: "S" },
          { AttributeName: "provider", AttributeType: "S" },
        ],
        BillingMode: "PAY_PER_REQUEST",
      }),
    );
    await dynamo.send(
      new CreateTableCommand({
        TableName: PROFILES_TABLE,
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

    queueUrl = `${endpoint}/${ACCOUNT_ID}/petroglyph-delta-trigger-sync-trigger.fifo`;
    await sqs.send(
      new CreateQueueCommand({
        QueueName: "petroglyph-delta-trigger-sync-trigger.fifo",
        Attributes: { FifoQueue: "true", VisibilityTimeout: "300" },
      }),
    );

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

  beforeEach(async () => {
    // Each test starts from an empty queue: the suite shares one LocalStack
    // FIFO queue, so a leftover bell would mask a "nothing enqueued" assertion.
    await drainBells();
  }, 30_000);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** The app under test: real vault and profile reads, real FIFO sends, no Graph anywhere. */
  function createSyncTriggerApp(): ReturnType<typeof createApp> {
    return createApp({
      readProfile: (userId, profileId) => getProfile(documents, PROFILES_TABLE, userId, profileId),
      readConnection: (userId, provider) => readConnection(documents, userId, provider),
      enqueueDeltaTrigger: createSyncTriggerEnqueuer(sqs, () => queueUrl),
    });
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

  /** A stored connection, as `/onedrive/connect` writes it. */
  async function storeConnection(
    connection: { userId: string; reconnectRequired: boolean } = {
      userId: "user-42",
      reconnectRequired: false,
    },
  ): Promise<void> {
    await documents.send(
      new PutCommand({
        TableName: tokenVaultsTableName(),
        Item: {
          userId: connection.userId,
          provider: "onedrive",
          accessToken: "access-token",
          refreshToken: "refresh-token",
          expirySeconds: 1_800_000_000,
          updatedAt: "2026-09-01T00:00:00.000Z",
          reconnectRequired: connection.reconnectRequired,
        },
      }),
    );
  }

  /** A stored profile, as `POST /profiles` writes it, or a soft-deleted one. */
  async function storeProfile(row: ProfileRow): Promise<void> {
    await documents.send(
      new PutCommand({
        TableName: PROFILES_TABLE,
        Item: {
          profileId: row.profileId,
          userId: row.userId,
          name: "Main",
          sourceFolderPath: "notes",
          pollingIntervalMinutes: 5,
          enabled: row.enabled ?? true,
          createdAt: "2026-09-01T00:00:00.000Z",
          updatedAt: "2026-09-01T00:00:00.000Z",
          ...(row.deletedAt === undefined ? {} : { deletedAt: row.deletedAt }),
          ...row.legacy,
        },
      }),
    );
  }

  async function post(userId: string, profileId = "profile-1"): Promise<Response> {
    return createSyncTriggerApp().request(`/profiles/${profileId}/sync-trigger`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await makeToken(userId)}` },
    });
  }

  async function drainBells(): Promise<QueuedBell[]> {
    const bells: QueuedBell[] = [];
    for (;;) {
      const received = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 1,
          MessageSystemAttributeNames: ["MessageGroupId"],
        }),
      );
      if (received.Messages === undefined || received.Messages.length === 0) {
        return bells;
      }
      for (const message of received.Messages) {
        bells.push({
          bell: deltaTriggerSchema.parse(JSON.parse(message.Body ?? "")),
          messageGroupId: message.Attributes?.["MessageGroupId"],
        });
        await sqs.send(
          new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }),
        );
      }
    }
  }

  it("answers 202 and enqueues one bell addressed to the named profile", async () => {
    await storeProfile({ userId: "user-42", profileId: "profile-1" });
    await storeConnection({ userId: "user-42", reconnectRequired: false });

    const response = await post("user-42");

    expect(response.status).toBe(202);
    expect(await response.json()).toStrictEqual({ status: "queued" });
    expect(await drainBells()).toStrictEqual([
      {
        bell: { userId: "user-42", provider: "onedrive", profileId: "profile-1" },
        messageGroupId: "user-42:onedrive",
      },
    ]);
  }, 60_000);

  it("collapses a second Sync Now for the same profile inside the dedupe window", async () => {
    await storeProfile({ userId: "user-double-click", profileId: "profile-1" });
    await storeConnection({ userId: "user-double-click", reconnectRequired: false });

    const first = await post("user-double-click");
    const second = await post("user-double-click");

    expect([first.status, second.status]).toStrictEqual([202, 202]);
    expect(await drainBells()).toStrictEqual([
      {
        bell: { userId: "user-double-click", provider: "onedrive", profileId: "profile-1" },
        messageGroupId: "user-double-click:onedrive",
      },
    ]);
  }, 60_000);

  it("keeps one delivery per profile so two profiles' triggers do not collapse", async () => {
    await storeProfile({ userId: "user-two-profiles", profileId: "profile-1" });
    await storeProfile({ userId: "user-two-profiles", profileId: "profile-2" });
    await storeConnection({ userId: "user-two-profiles", reconnectRequired: false });

    const first = await post("user-two-profiles", "profile-1");
    const repeat = await post("user-two-profiles", "profile-1");
    const second = await post("user-two-profiles", "profile-2");

    expect([first.status, repeat.status, second.status]).toStrictEqual([202, 202, 202]);
    const bells = await drainBells();
    expect(bells).toHaveLength(2);
    expect(bells.map((queued) => queued.bell)).toEqual(
      expect.arrayContaining([
        { userId: "user-two-profiles", provider: "onedrive", profileId: "profile-1" },
        { userId: "user-two-profiles", provider: "onedrive", profileId: "profile-2" },
      ]),
    );
  }, 60_000);

  it("rejects a disabled profile with profile_inactive and walks no other profile", async () => {
    await storeProfile({
      userId: "user-ineligible",
      profileId: "profile-ineligible",
      enabled: false,
    });
    await storeProfile({
      userId: "user-ineligible",
      profileId: "profile-eligible",
      enabled: true,
    });
    await storeConnection({ userId: "user-ineligible", reconnectRequired: false });

    const response = await post("user-ineligible", "profile-ineligible");
    const body = (await response.json()) as ErrorEnvelope;

    expect(response.status).toBe(409);
    expect(body.error.code).toBe("profile_inactive");
    expect(await drainBells()).toStrictEqual([]);
  }, 60_000);

  it("accepts an enabled profile whose legacy row still carries active: false", async () => {
    await storeProfile({
      userId: "user-legacy-active",
      profileId: "profile-1",
      legacy: { active: false, initialSyncEnabled: true },
    });
    await storeConnection({ userId: "user-legacy-active", reconnectRequired: false });

    const response = await post("user-legacy-active");

    expect(response.status).toBe(202);
    expect(await drainBells()).toHaveLength(1);
  }, 60_000);

  it("answers 410 with profile_deleted and enqueues nothing once the profile is soft-deleted", async () => {
    await storeProfile({
      userId: "user-deleted-profile",
      profileId: "profile-deleted",
      deletedAt: "2026-11-21T00:00:00.000Z",
    });
    await storeConnection({ userId: "user-deleted-profile", reconnectRequired: false });

    const response = await post("user-deleted-profile", "profile-deleted");
    const body = (await response.json()) as ErrorEnvelope;

    expect(response.status).toBe(410);
    expect(body.error.code).toBe("profile_deleted");
    expect(await drainBells()).toStrictEqual([]);
  }, 60_000);

  it("answers 404 for a profile the caller does not own and enqueues nothing", async () => {
    await storeProfile({ userId: "user-someone-else", profileId: "profile-1" });
    await storeConnection({ userId: "user-unknown-profile", reconnectRequired: false });

    const response = await post("user-unknown-profile", "profile-1");
    const body = (await response.json()) as ErrorEnvelope;

    expect(response.status).toBe(404);
    expect(body.error.code).toBe("not_found");
    expect(await drainBells()).toStrictEqual([]);
  }, 60_000);

  it("refuses with no_connection and enqueues nothing when onboarding stored no connection", async () => {
    await storeProfile({ userId: "user-never-onboarded", profileId: "profile-1" });

    const response = await post("user-never-onboarded");
    const body = (await response.json()) as ErrorEnvelope;

    expect(response.status).toBe(409);
    expect(body.error.code).toBe("no_connection");
    expect(body.error.message).toMatch(/onboard/);
    expect(await drainBells()).toStrictEqual([]);
  }, 60_000);

  it("refuses with reconnect_required and enqueues nothing when the grant is dead", async () => {
    await storeProfile({ userId: "user-dead-grant", profileId: "profile-1" });
    await storeConnection({ userId: "user-dead-grant", reconnectRequired: true });

    const response = await post("user-dead-grant");
    const body = (await response.json()) as ErrorEnvelope;

    expect(response.status).toBe(409);
    expect(body.error.code).toBe("reconnect_required");
    expect(body.error.message).toMatch(/reconnect/i);
    expect(await drainBells()).toStrictEqual([]);
  }, 60_000);

  it("rejects a request without a JWT and enqueues nothing", async () => {
    await storeProfile({ userId: "user-42", profileId: "profile-1" });
    await storeConnection({ userId: "user-42", reconnectRequired: false });

    const response = await createSyncTriggerApp().request("/profiles/profile-1/sync-trigger", {
      method: "POST",
    });

    expect(response.status).toBe(401);
    expect(await drainBells()).toStrictEqual([]);
  }, 60_000);

  it("never reaches Microsoft, so a Sync Now cannot walk OneDrive from the API", async () => {
    await storeProfile({ userId: "user-no-graph", profileId: "profile-1" });
    await storeConnection({ userId: "user-no-graph", reconnectRequired: false });
    const fetchStub = vi.fn(() => {
      throw new Error("Sync Now must not call Microsoft: the adapter owns the walk.");
    });
    vi.stubGlobal("fetch", fetchStub);

    const response = await post("user-no-graph");

    expect(response.status).toBe(202);
    expect(fetchStub).not.toHaveBeenCalled();
  }, 60_000);
});
