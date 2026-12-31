import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { DynamoDBClient, CreateTableCommand } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoDBEventLogWriter, type EventLogWriter } from "./event-log.js";
import type { CloudEvent } from "./cloud-event.js";

describe("event log writer against LocalStack DDB", () => {
  let container: StartedTestContainer | undefined;
  let writer: EventLogWriter;
  let docClient: DynamoDBDocumentClient;
  const tableName = "event-log-int";
  const syncProfilesTable = "sync-profiles-int";

  beforeAll(async () => {
    container = await new GenericContainer("localstack/localstack:3.8.1")
      .withExposedPorts(4566)
      .withEnvironment({
        SERVICES: "dynamodb",
        AWS_ACCESS_KEY_ID: "test",
        AWS_SECRET_ACCESS_KEY: "test",
        AWS_DEFAULT_REGION: "eu-west-2",
      })
      .withWaitStrategy(Wait.forLogMessage(/Ready\./))
      .start();

    const endpoint = `http://${container.getHost()}:${container.getMappedPort(4566)}`;
    const dynamoClient = new DynamoDBClient({
      region: "eu-west-2",
      endpoint,
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
    });
    await dynamoClient.send(
      new CreateTableCommand({
        TableName: tableName,
        KeySchema: [
          { AttributeName: "source", KeyType: "HASH" },
          { AttributeName: "id", KeyType: "RANGE" },
        ],
        AttributeDefinitions: [
          { AttributeName: "source", AttributeType: "S" },
          { AttributeName: "id", AttributeType: "S" },
        ],
        BillingMode: "PAY_PER_REQUEST",
      }),
    );
    await dynamoClient.send(
      new CreateTableCommand({
        TableName: syncProfilesTable,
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
    docClient = DynamoDBDocumentClient.from(dynamoClient);
    writer = new DynamoDBEventLogWriter({ client: docClient, tableName });
  }, 180_000);

  afterAll(async () => {
    await container?.stop();
  }, 30_000);

  it("put-if-absent really gates a duplicate source+id at write time", async () => {
    const document: CloudEvent<{ profileId: string; s3Key: string }> = {
      specversion: "1.0" as const,
      id: "75bcad3e-9e61-4f2e-9f4d-1f48f723c186",
      source: "onedrive://profiles/p1",
      type: "petroglyph.file.staged",
      time: "2026-09-03T12:00:00Z",
      datacontenttype: "application/json",
      dataschema: "https://schemas.petroglyph.dev/file-staged/v1.json",
      data: { profileId: "p1", s3Key: "staging/v1/p1/a/b.pdf" },
    };

    expect(await writer.putIfAbsent(document)).toBe(true);
    expect(await writer.putIfAbsent(document)).toBe(false);
  }, 30_000);

  it("writes no row when the supplied condition check fails", async () => {
    await docClient.send(
      new PutCommand({
        TableName: syncProfilesTable,
        Item: {
          userId: "user-guard",
          profileId: "profile-deleted",
          deletedAt: "2026-09-02T00:00:00.000Z",
        },
      }),
    );
    const document: CloudEvent<{ profileId: string }> = {
      specversion: "1.0" as const,
      id: "guarded-deleted-profile",
      source: "onedrive://profiles/profile-deleted",
      type: "petroglyph.file.staged",
      time: "2026-09-03T12:00:00Z",
      datacontenttype: "application/json",
      dataschema: "https://schemas.petroglyph.dev/file-staged/v1.json",
      data: { profileId: "profile-deleted" },
    };

    expect(
      await writer.putIfAbsent(document, {
        tableName: syncProfilesTable,
        key: { userId: "user-guard", profileId: "profile-deleted" },
        conditionExpression: "attribute_exists(userId) AND attribute_not_exists(deletedAt)",
      }),
    ).toBe("condition-failed");
    // If the guarded write had stored a row, the unguarded put would dedupe.
    expect(await writer.putIfAbsent(document)).toBe(true);
  }, 30_000);

  it("different ids on the same source coexist", async () => {
    const base: Omit<CloudEvent<{ profileId: string; s3Key: string }>, "id"> = {
      specversion: "1.0" as const,
      source: "onedrive://profiles/p1",
      type: "petroglyph.file.staged",
      time: "2026-09-03T12:00:00Z",
      datacontenttype: "application/json",
      dataschema: "https://schemas.petroglyph.dev/file-staged/v1.json",
      data: { profileId: "p1", s3Key: "staging/v1/p1/a/b.pdf" },
    };

    expect(await writer.putIfAbsent({ ...base, id: "id-1" })).toBe(true);
    expect(await writer.putIfAbsent({ ...base, id: "id-2" })).toBe(true);
    expect(await writer.putIfAbsent({ ...base, id: "id-1" })).toBe(false);
  }, 30_000);
});
