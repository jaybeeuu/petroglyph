import { describe, expect, it } from "vitest";
import type { ScanCommand } from "@aws-sdk/lib-dynamodb";
import type { ProfileScanDocumentClient } from "@petroglyph/core";
import { DynamoDBStuckProfileScanner } from "./stuck-profile-scanner-ddb.js";

interface ScanInput {
  TableName?: string;
  FilterExpression?: string;
  ProjectionExpression?: string;
  ExpressionAttributeNames?: { [key: string]: string };
  ExclusiveStartKey?: { [key: string]: unknown };
}

function scanInput(command: ScanCommand): ScanInput {
  return command.input as ScanInput;
}

interface Page {
  Items?: { [key: string]: unknown }[];
  LastEvaluatedKey?: { [key: string]: unknown };
}

function createClient(pages: Page[]): {
  client: ProfileScanDocumentClient;
  inputs: ScanInput[];
} {
  const inputs: ScanInput[] = [];
  const client: ProfileScanDocumentClient = {
    send(command) {
      inputs.push(scanInput(command));
      return Promise.resolve(pages.shift() ?? {});
    },
  };
  return { client, inputs };
}

describe("DynamoDBStuckProfileScanner", () => {
  it("filters to deleted profiles without purgedAt and projects the purge fields", async () => {
    const { client, inputs } = createClient([{ Items: [] }]);

    await new DynamoDBStuckProfileScanner({
      client,
      tableName: "sync-profiles",
    }).scanPurgeCandidates();

    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({
      TableName: "sync-profiles",
      FilterExpression: "attribute_exists(#deletedAt) AND attribute_not_exists(#purgedAt)",
      ProjectionExpression: "#profileId, #deletedAt, #purgedAt",
      ExpressionAttributeNames: {
        "#profileId": "profileId",
        "#deletedAt": "deletedAt",
        "#purgedAt": "purgedAt",
      },
    });
    expect(inputs[0]?.ExclusiveStartKey).toBeUndefined();
  });

  it("follows LastEvaluatedKey across pages until the scan is exhausted", async () => {
    const { client, inputs } = createClient([
      {
        Items: [{ profileId: "profile-1", deletedAt: "2026-12-27T09:00:00.000Z" }],
        LastEvaluatedKey: { userId: "user-1", profileId: "profile-1" },
      },
      {
        Items: [{ profileId: "profile-2", deletedAt: "2026-12-27T10:00:00.000Z" }],
      },
    ]);

    const candidates = await new DynamoDBStuckProfileScanner({
      client,
      tableName: "sync-profiles",
    }).scanPurgeCandidates();

    expect(candidates).toEqual([
      { profileId: "profile-1", deletedAt: "2026-12-27T09:00:00.000Z" },
      { profileId: "profile-2", deletedAt: "2026-12-27T10:00:00.000Z" },
    ]);
    expect(inputs).toHaveLength(2);
    expect(inputs[1]?.ExclusiveStartKey).toEqual({ userId: "user-1", profileId: "profile-1" });
  });

  it("rejects a scanned row whose attributes fail validation", async () => {
    const { client } = createClient([
      {
        Items: [{ profileId: "profile-1", deletedAt: "not-a-timestamp" }],
      },
    ]);

    await expect(
      new DynamoDBStuckProfileScanner({ client, tableName: "sync-profiles" }).scanPurgeCandidates(),
    ).rejects.toThrow();
  });
});
