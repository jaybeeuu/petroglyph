import { describe, expect, it, vi } from "vitest";
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { DynamoDBStagedChangeLog, type ChangeLogDocumentClient } from "./change-log-ddb.js";
import type { StagedChangeInput } from "./change-log.js";

interface CommandInput {
  [key: string]: unknown;
}

function createChange(): StagedChangeInput {
  return {
    profileId: "p1",
    subscriptionId: "subscription-1",
    changeId: "p1:item-1:file:etag-1",
    itemId: "item-1",
    kind: "stage",
    relativePath: "notes",
    name: "a.pdf",
    mimeType: "application/pdf",
    s3Key: "staging/v1/p1/notes/a.pdf",
    recordedAt: "2026-09-01T00:00:00.000Z",
  };
}

function inputAt(send: ReturnType<typeof vi.fn>, index: number): CommandInput {
  return (send.mock.calls[index] as [{ input: CommandInput }])[0].input;
}

type SendResult = Awaited<ReturnType<ChangeLogDocumentClient["send"]>>;

function createStore(send: (command: unknown) => Promise<SendResult>): DynamoDBStagedChangeLog {
  const client: ChangeLogDocumentClient = {
    send(command) {
      return send(command);
    },
  };
  return new DynamoDBStagedChangeLog({
    client,
    tableName: "petroglyph-staged-changes",
  });
}

function transactionCancelled(reasons: string[]): TransactionCanceledException {
  return new TransactionCanceledException({
    message: "Transaction cancelled",
    $metadata: {},
    CancellationReasons: reasons.map((code) => ({ Code: code, Message: code })),
  });
}

const GUARD = {
  tableName: "petroglyph-sync-profiles",
  userId: "user-1",
  profileId: "p1",
};

describe("DynamoDBStagedChangeLog.append with a live-profile guard", () => {
  it("allocates the seq and commits the rows under the profile condition", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Items: [{ profileId: "p1", seq: "!seq", count: 7 }] })
      .mockResolvedValueOnce({});

    const outcome = await createStore(send).append(createChange(), GUARD);

    expect(outcome).toEqual({ status: "appended" });
    expect(inputAt(send, 0)).toMatchObject({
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
            TableName: "petroglyph-staged-changes",
            Key: { profileId: "p1", seq: "!seq" },
            UpdateExpression: "ADD #count :one",
          },
        },
      ],
    });
    expect(inputAt(send, 1)).toMatchObject({
      KeyConditionExpression: "profileId = :profileId AND #seq = :counter",
      ExpressionAttributeValues: { ":profileId": "p1", ":counter": "!seq" },
    });
    expect(inputAt(send, 2)).toMatchObject({
      TransactItems: [
        {
          ConditionCheck: {
            TableName: "petroglyph-sync-profiles",
            Key: { userId: "user-1", profileId: "p1" },
            ConditionExpression: "attribute_exists(userId) AND attribute_not_exists(deletedAt)",
          },
        },
        {
          Put: {
            TableName: "petroglyph-staged-changes",
            Item: { profileId: "p1", seq: "00000000000000000007", itemId: "item-1" },
          },
        },
        {
          Put: {
            Item: {
              profileId: "p1",
              seq: "~change#p1:item-1:file:etag-1",
            },
            ConditionExpression: "attribute_not_exists(#seq)",
          },
        },
      ],
    });
  });

  it("returns profile-deleted without touching the counter when the profile is already deleted", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(transactionCancelled(["ConditionalCheckFailed", "None"]));

    const outcome = await createStore(send).append(createChange(), GUARD);

    expect(outcome).toEqual({ status: "profile-deleted" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("returns profile-deleted without writing the rows when the delete wins before commit", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Items: [{ profileId: "p1", seq: "!seq", count: 8 }] })
      .mockRejectedValueOnce(transactionCancelled(["ConditionalCheckFailed", "None", "None"]));

    const outcome = await createStore(send).append(createChange(), GUARD);

    expect(outcome).toEqual({ status: "profile-deleted" });
  });

  it("still reports a duplicate when the guarded profile is live but the marker exists", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Items: [{ profileId: "p1", seq: "!seq", count: 8 }] })
      .mockRejectedValueOnce(transactionCancelled(["None", "None", "ConditionalCheckFailed"]));

    const outcome = await createStore(send).append(createChange(), GUARD);

    expect(outcome).toEqual({ status: "duplicate" });
  });
});
