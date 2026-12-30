import { describe, expect, it, vi } from "vitest";
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import type { TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  DynamoDBDeltaCursorStore,
  type DeltaCursorDocumentClient,
} from "./delta-cursor-store-ddb.js";

const CURSOR = {
  deltaLink: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=next",
  updatedAt: "2026-09-01T00:00:00.000Z",
};

const GUARD = {
  tableName: "petroglyph-sync-profiles",
  userId: "user-1",
  profileId: "p1",
};

function createClient(send: ReturnType<typeof vi.fn>): DeltaCursorDocumentClient {
  return { send: send as DeltaCursorDocumentClient["send"] };
}

describe("DynamoDBDeltaCursorStore.read", () => {
  it("returns null for a retired legacy row that carries only deltaToken", async () => {
    const send = vi.fn().mockResolvedValue({
      Item: {
        profileId: "p1",
        deltaToken: "legacy-opaque-token",
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
    });
    const store = new DynamoDBDeltaCursorStore({
      client: createClient(send),
      tableName: "petroglyph-delta-tokens",
    });

    await expect(store.read("p1")).resolves.toBeNull();
  });
});

describe("DynamoDBDeltaCursorStore.clear", () => {
  it("removes deltaLink and leaves a retired legacy deltaToken attribute untouched", async () => {
    const send = vi.fn().mockResolvedValue({});
    const store = new DynamoDBDeltaCursorStore({
      client: createClient(send),
      tableName: "petroglyph-delta-tokens",
    });

    await store.clear("p1");

    const command = (send.mock.calls[0] as [UpdateCommand])[0];
    expect(command.input).toMatchObject({
      TableName: "petroglyph-delta-tokens",
      Key: { profileId: "p1" },
      UpdateExpression: "REMOVE deltaLink SET updatedAt = :updatedAt",
      ConditionExpression: "attribute_exists(profileId)",
    });
    expect(command.input.UpdateExpression).not.toContain("deltaToken");
  });

  it("clears only under a live-profile condition when given a guard", async () => {
    const send = vi.fn().mockResolvedValue({});
    const store = new DynamoDBDeltaCursorStore({
      client: createClient(send),
      tableName: "petroglyph-delta-tokens",
    });

    await store.clear("p1", GUARD);

    const command = (send.mock.calls[0] as [TransactWriteCommand])[0];
    expect(command.input).toMatchObject({
      TransactItems: [
        {
          ConditionCheck: {
            TableName: "petroglyph-sync-profiles",
            Key: { userId: "user-1", profileId: "p1" },
            ConditionExpression: "attribute_exists(userId) AND attribute_not_exists(deletedAt)",
          },
        },
        {
          Update: {
            TableName: "petroglyph-delta-tokens",
            Key: { profileId: "p1" },
            UpdateExpression: "REMOVE deltaLink SET updatedAt = :updatedAt",
          },
        },
      ],
    });
  });

  it("clears nothing when the guarded profile is deleted", async () => {
    const send = vi.fn().mockRejectedValue(
      new TransactionCanceledException({
        message: "Transaction cancelled",
        $metadata: {},
        CancellationReasons: [{ Code: "ConditionalCheckFailed" }, { Code: "None" }],
      }),
    );
    const store = new DynamoDBDeltaCursorStore({
      client: createClient(send),
      tableName: "petroglyph-delta-tokens",
    });

    await expect(store.clear("p1", GUARD)).resolves.toBeUndefined();
  });
});

describe("DynamoDBDeltaCursorStore.write", () => {
  it("writes the cursor under a live-profile condition when given a guard", async () => {
    const send = vi.fn().mockResolvedValue({});
    const store = new DynamoDBDeltaCursorStore({
      client: createClient(send),
      tableName: "petroglyph-delta-tokens",
    });

    await store.write("p1", CURSOR, GUARD);

    const command = (send.mock.calls[0] as [TransactWriteCommand])[0];
    expect(command.input).toMatchObject({
      TransactItems: [
        {
          ConditionCheck: {
            TableName: "petroglyph-sync-profiles",
            Key: { userId: "user-1", profileId: "p1" },
            ConditionExpression: "attribute_exists(userId) AND attribute_not_exists(deletedAt)",
          },
        },
        {
          Update: {
            TableName: "petroglyph-delta-tokens",
            Key: { profileId: "p1" },
            UpdateExpression: "SET deltaLink = :deltaLink, updatedAt = :updatedAt",
          },
        },
      ],
    });
  });

  it("writes no cursor when the profile guard reports the row deleted", async () => {
    const send = vi.fn().mockRejectedValue(
      new TransactionCanceledException({
        message: "Transaction cancelled",
        $metadata: {},
        CancellationReasons: [{ Code: "ConditionalCheckFailed" }, { Code: "None" }],
      }),
    );
    const store = new DynamoDBDeltaCursorStore({
      client: createClient(send),
      tableName: "petroglyph-delta-tokens",
    });

    await expect(store.write("p1", CURSOR, GUARD)).resolves.toBeUndefined();
  });

  it("still updates the cursor unconditionally when no guard is given", async () => {
    const send = vi.fn().mockResolvedValue({});
    const store = new DynamoDBDeltaCursorStore({
      client: createClient(send),
      tableName: "petroglyph-delta-tokens",
    });

    await store.write("p1", CURSOR);

    const command = (send.mock.calls[0] as [UpdateCommand])[0];
    expect(command.input).toMatchObject({
      TableName: "petroglyph-delta-tokens",
      Key: { profileId: "p1" },
    });
  });

  it("rethrows a transaction cancellation that is not the profile guard", async () => {
    const send = vi.fn().mockRejectedValue(
      new TransactionCanceledException({
        message: "Transaction cancelled",
        $metadata: {},
        CancellationReasons: [{ Code: "TransactionConflict" }, { Code: "None" }],
      }),
    );
    const store = new DynamoDBDeltaCursorStore({
      client: createClient(send),
      tableName: "petroglyph-delta-tokens",
    });

    await expect(store.write("p1", CURSOR, GUARD)).rejects.toThrow("Transaction cancelled");
  });
});
