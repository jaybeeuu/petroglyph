import { describe, expect, it } from "vitest";
import type { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { createFindLiveProfile, type ProfileLookupClient } from "./dispatch-lambda.js";

interface QueryInput {
  TableName?: string;
  IndexName?: string;
  KeyConditionExpression?: string;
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
  client: ProfileLookupClient;
  inputs: QueryInput[];
} {
  const inputs: QueryInput[] = [];
  const client: ProfileLookupClient = {
    send(command) {
      inputs.push(queryInput(command));
      return Promise.resolve(pages.shift() ?? {});
    },
  };
  return { client, inputs };
}

describe("createFindLiveProfile", () => {
  it("queries profileId-index across pages, validates the row and caches the guard for the invocation", async () => {
    const { client, inputs } = createClient([
      {
        Items: [{ userId: "user-1", profileId: "p1" }],
        LastEvaluatedKey: { profileId: "p1", userId: "user-1" },
      },
      { Items: [] },
    ]);
    const findLiveProfile = createFindLiveProfile(client, "sync-profiles");

    const first = await findLiveProfile("p1");
    const second = await findLiveProfile("p1");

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

    await expect(createFindLiveProfile(client, "sync-profiles")("p1")).resolves.toBeNull();
  });

  it("returns null when no profile matches", async () => {
    const { client } = createClient([{ Items: [] }]);

    await expect(createFindLiveProfile(client, "sync-profiles")("p1")).resolves.toBeNull();
  });

  it("rejects a profile row that fails validation", async () => {
    const { client } = createClient([
      { Items: [{ userId: "user-1", profileId: "p1", deletedAt: 42 }] },
    ]);

    await expect(createFindLiveProfile(client, "sync-profiles")("p1")).rejects.toThrow();
  });
});
