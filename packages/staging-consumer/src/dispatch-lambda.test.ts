import { describe, expect, it } from "vitest";
import type { QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { ProfileIndexDocumentClient } from "@petroglyph/core";
import { LiveProfileLookup } from "./profile-lookup-ddb.js";

interface QueryInput {
  TableName?: string;
  IndexName?: string;
  KeyConditionExpression?: string;
  ProjectionExpression?: string;
  ExpressionAttributeValues?: { [key: string]: unknown };
  ExclusiveStartKey?: { [key: string]: unknown };
}

function queryInput(command: QueryCommand): QueryInput {
  return command.input as QueryInput;
}

interface Page {
  Items?: { [key: string]: unknown }[];
  LastEvaluatedKey?: { [key: string]: unknown };
}

function createClient(pages: Page[]): {
  client: ProfileIndexDocumentClient;
  inputs: QueryInput[];
} {
  const inputs: QueryInput[] = [];
  const client: ProfileIndexDocumentClient = {
    send(command) {
      inputs.push(queryInput(command));
      return Promise.resolve(pages.shift() ?? {});
    },
  };
  return { client, inputs };
}

describe("LiveProfileLookup", () => {
  it("queries profileId-index across pages, validates the row and caches the guard for the invocation", async () => {
    const { client, inputs } = createClient([
      {
        Items: [{ userId: "user-1", profileId: "p1" }],
        LastEvaluatedKey: { profileId: "p1", userId: "user-1" },
      },
      { Items: [] },
    ]);
    const lookup = new LiveProfileLookup({ client, tableName: "sync-profiles" });

    const first = await lookup.find("p1");
    const second = await lookup.find("p1");

    expect(first).toEqual({
      tableName: "sync-profiles",
      userId: "user-1",
      profileId: "p1",
    });
    expect(second).toEqual(first);
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toMatchObject({
      TableName: "sync-profiles",
      IndexName: "profileId-index",
      KeyConditionExpression: "profileId = :profileId",
      ProjectionExpression: "userId, profileId, deletedAt",
      ExpressionAttributeValues: { ":profileId": "p1" },
    });
    expect(inputs[0]?.ExclusiveStartKey).toBeUndefined();
    expect(inputs[1]?.ExclusiveStartKey).toEqual({ profileId: "p1", userId: "user-1" });
  });

  it("returns null when the profile row carries deletedAt", async () => {
    const { client } = createClient([
      {
        Items: [{ userId: "user-1", profileId: "p1", deletedAt: "2026-09-02T00:00:00.000Z" }],
      },
    ]);

    await expect(
      new LiveProfileLookup({ client, tableName: "sync-profiles" }).find("p1"),
    ).resolves.toBeNull();
  });

  it("rejects an empty index result so dispatch retries instead of dropping the event", async () => {
    const { client } = createClient([{ Items: [] }]);

    await expect(
      new LiveProfileLookup({ client, tableName: "sync-profiles" }).find("p1"),
    ).rejects.toThrow(/not indexed by profileId-index/);
  });

  it("rejects a profile row that fails validation", async () => {
    const { client } = createClient([
      { Items: [{ userId: "user-1", profileId: "p1", deletedAt: 42 }] },
    ]);

    await expect(
      new LiveProfileLookup({ client, tableName: "sync-profiles" }).find("p1"),
    ).rejects.toThrow();
  });
});
