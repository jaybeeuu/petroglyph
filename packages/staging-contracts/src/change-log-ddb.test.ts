import { describe, expect, it, vi } from "vitest";
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { BatchWriteCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoDBStagedChangeLog, type ChangeLogDocumentClient } from "./change-log-ddb.js";
import type { StagedChangeInput } from "./change-log.js";

function createChange(overrides: Partial<StagedChangeInput> = {}): StagedChangeInput {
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
    ...overrides,
  };
}

interface CommandInput {
  [key: string]: unknown;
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

/** A real cancellation: the transaction wrote nothing and named each item's reason. */
function transactionCancelled(...codes: string[]): TransactionCanceledException {
  return new TransactionCanceledException({
    message: `Transaction cancelled because of ${codes.join(", ")}`,
    $metadata: {},
    CancellationReasons: codes.map((code) => ({ Code: code, Message: code })),
  });
}

const GUARD = {
  tableName: "petroglyph-sync-profiles",
  userId: "user-1",
  profileId: "p1",
};

/** A fake profile guard counter: the increment transaction then the strong read. */
function createCounterSend(): {
  send: ReturnType<typeof vi.fn<(command: unknown) => Promise<SendResult>>>;
  count: () => number;
} {
  let counter = 0;
  const send = vi.fn<(command: unknown) => Promise<SendResult>>().mockImplementation((command) => {
    if (command instanceof TransactWriteCommand) {
      const items = command.input.TransactItems ?? [];
      if (items.some((item) => item.Update !== undefined)) {
        counter += 1;
      }
      return Promise.resolve({});
    }
    if (command instanceof QueryCommand) {
      return Promise.resolve({
        Items: [{ profileId: "p1", seq: "!seq", count: counter }],
      });
    }
    return Promise.reject(new Error("unexpected command"));
  });
  return { send, count: () => counter };
}

describe("DynamoDBStagedChangeLog.append", () => {
  it("writes the row and its dedupe marker in one transaction, under the padded seq key", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Attributes: { count: 7 } }) // counter
      .mockResolvedValueOnce({}); // transaction

    await createStore(send).append(createChange());

    expect(inputAt(send, 0)).toMatchObject({
      TableName: "petroglyph-staged-changes",
      Key: { profileId: "p1", seq: "!seq" },
      UpdateExpression: "ADD #count :one",
      ReturnValues: "UPDATED_NEW",
    });

    expect(inputAt(send, 1)).toMatchObject({
      TransactItems: [
        {
          Put: {
            TableName: "petroglyph-staged-changes",
            Item: {
              profileId: "p1",
              subscriptionId: "subscription-1",
              seq: "00000000000000000007",
              itemId: "item-1",
              kind: "stage",
            },
            ConditionExpression: "attribute_not_exists(#seq)",
          },
        },
        {
          Put: {
            TableName: "petroglyph-staged-changes",
            Item: {
              profileId: "p1",
              seq: "~change#p1:item-1:file:etag-1",
              changeId: "p1:item-1:file:etag-1",
            },
            ConditionExpression: "attribute_not_exists(#seq)",
          },
        },
      ],
    });
  });

  it("reports a redelivered change as a duplicate without a second write", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Attributes: { count: 8 } })
      .mockRejectedValueOnce(transactionCancelled("None", "ConditionalCheckFailed"));

    const outcome = await createStore(send).append(createChange());

    expect(outcome).toEqual({ status: "duplicate" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("surfaces a cancellation the marker did not cause, and the retry then appends", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Attributes: { count: 8 } })
      .mockRejectedValueOnce(transactionCancelled("TransactionConflict", "None"))
      .mockResolvedValueOnce({ Attributes: { count: 9 } })
      .mockResolvedValueOnce({});

    const store = createStore(send);

    await expect(store.append(createChange())).rejects.toThrow("Transaction cancelled");
    expect(await store.append(createChange())).toEqual({ status: "appended" });
    expect(inputAt(send, 3)).toMatchObject({
      TransactItems: [
        { Put: { Item: { profileId: "p1", seq: "00000000000000000009" } } },
        { Put: { Item: { seq: "~change#p1:item-1:file:etag-1" } } },
      ],
    });
  });

  it("surfaces a write failure rather than reporting an append that did not happen", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Attributes: { count: 8 } })
      .mockRejectedValueOnce(new Error("transaction unavailable"));

    await expect(createStore(send).append(createChange())).rejects.toThrow(
      "transaction unavailable",
    );
  });

  it("fails loudly when the counter returns no value rather than writing an unnumbered row", async () => {
    const send = vi.fn().mockResolvedValueOnce({});

    await expect(createStore(send).append(createChange())).rejects.toThrow(/count/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("requests a strongly consistent counter read when allocating a guarded seq", async () => {
    const { send } = createCounterSend();

    await createStore(send).append(createChange(), GUARD);

    const query = send.mock.calls
      .map((call) => call[0])
      .find((command) => command instanceof QueryCommand);
    if (query === undefined) {
      throw new Error("expected a counter query");
    }
    expect(query.input.ConsistentRead).toBe(true);
  });

  it("gives two guarded appends distinct seqs", async () => {
    const { send, count } = createCounterSend();
    const store = createStore(send);

    expect(await store.append(createChange(), GUARD)).toEqual({ status: "appended" });
    expect(
      await store.append(
        createChange({ itemId: "item-2", changeId: "p1:item-2:file:etag-1" }),
        GUARD,
      ),
    ).toEqual({ status: "appended" });

    const changeSeqs = send.mock.calls
      .map((call) => call[0])
      .filter((command): command is TransactWriteCommand => command instanceof TransactWriteCommand)
      .flatMap((command) => command.input.TransactItems ?? [])
      .flatMap((item) => {
        const seq: unknown = item.Put?.Item?.["seq"];
        return typeof seq === "string" && !seq.startsWith("~") ? [seq] : [];
      });
    expect(changeSeqs).toEqual(["00000000000000000001", "00000000000000000002"]);
    expect(count()).toBe(2);
  });

  it("surfaces a change-row seq collision instead of reporting a duplicate", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Attributes: { count: 2 } })
      .mockRejectedValueOnce(transactionCancelled("ConditionalCheckFailed", "None"));

    await expect(createStore(send).append(createChange())).rejects.toThrow("Transaction cancelled");
  });

  it("rejects a malformed guarded counter record instead of writing an unnumbered row", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Items: [{ profileId: "p1", seq: "!seq", count: "many" }] });

    await expect(createStore(send).append(createChange(), GUARD)).rejects.toThrow(/count/);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("DynamoDBStagedChangeLog.read", () => {
  it("reads the profile's seq range strictly after the cursor, ascending, ceilinged above every digit", async () => {
    const send = vi.fn().mockResolvedValueOnce({ Items: [] });

    await createStore(send).read({ profileId: "p1", after: 3, limit: 25 });

    const input = inputAt(send, 0);
    expect(input).toMatchObject({
      TableName: "petroglyph-staged-changes",
      KeyConditionExpression: "profileId = :profileId AND #seq BETWEEN :from AND :to",
      ExpressionAttributeValues: {
        ":profileId": "p1",
        ":from": "00000000000000000004",
        ":to": ":",
      },
      ScanIndexForward: true,
      Limit: 25,
    });
  });

  it("reads from the first seq when no cursor is given, excluding the counter and change markers", async () => {
    const send = vi.fn().mockResolvedValueOnce({ Items: [] });

    await createStore(send).read({ profileId: "p1" });

    expect(inputAt(send, 0)).toMatchObject({
      ExpressionAttributeValues: { ":from": "00000000000000000001", ":to": ":" },
    });
  });

  it("returns no rows when the cursor is at the maximum seq instead of querying past it", async () => {
    const send = vi.fn();

    const changes = await createStore(send).read({ profileId: "p1", after: 10 ** 20 - 1 });

    expect(changes).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("reads from the next key after the largest exact integer cursor", async () => {
    const send = vi.fn().mockResolvedValueOnce({ Items: [] });

    await createStore(send).read({ profileId: "p1", after: Number.MAX_SAFE_INTEGER });

    expect(inputAt(send, 0)).toMatchObject({
      ExpressionAttributeValues: {
        ":from": "00009007199254740992",
        ":to": ":",
      },
    });
  });

  it("unpads a stored seq back to a number so the cursor arithmetic stays numeric", async () => {
    const send = vi.fn().mockResolvedValueOnce({
      Items: [
        {
          profileId: "p1",
          subscriptionId: "subscription-1",
          seq: "00000000000000000011",
          changeId: "p1:item-1:delete:",
          itemId: "item-1",
          kind: "delete",
          relativePath: "notes",
          recordedAt: "2026-09-01T00:00:00.000Z",
        },
      ],
      LastEvaluatedKey: { profileId: "p1", seq: "00000000000000000011" },
    });

    const changes = await createStore(send).read({ profileId: "p1" });

    expect(changes[0]).toMatchObject({ seq: 11, kind: "delete", itemId: "item-1" });
  });
});

function batchDeleteKeys(command: BatchWriteCommand): { [attribute: string]: unknown }[] {
  const requests = command.input.RequestItems?.["petroglyph-staged-changes"] ?? [];
  return requests.flatMap((request) =>
    request.DeleteRequest === undefined || request.DeleteRequest.Key === undefined
      ? []
      : [request.DeleteRequest.Key],
  );
}

describe("DynamoDBStagedChangeLog.purgeProfile", () => {
  it("deletes every row in the profile partition, including the counter and markers", async () => {
    const deletedKeys: unknown[] = [];
    const send = vi.fn((command: unknown) => {
      if (command instanceof QueryCommand) {
        const limit = command.input.Limit ?? 100;
        const items =
          deletedKeys.length === 0
            ? [
                { profileId: "p1", seq: "!seq" },
                { profileId: "p1", seq: "~change#change-1" },
                { profileId: "p1", seq: "00000000000000000001" },
              ]
            : [];
        return Promise.resolve({ Items: items.slice(0, limit) });
      }
      if (command instanceof BatchWriteCommand) {
        deletedKeys.push(...batchDeleteKeys(command));
        return Promise.resolve({});
      }
      return Promise.reject(new Error("unexpected command"));
    });

    const outcome = await createStore(send).purgeProfile("p1");

    expect(outcome).toEqual({ status: "complete" });
    expect(deletedKeys).toEqual([
      { profileId: "p1", seq: "!seq" },
      { profileId: "p1", seq: "~change#change-1" },
      { profileId: "p1", seq: "00000000000000000001" },
    ]);
  });

  it("rejects a partition row whose seq is not a non-empty string", async () => {
    const send = vi.fn().mockResolvedValueOnce({ Items: [{ profileId: "p1", seq: 42 }] });

    await expect(createStore(send).purgeProfile("p1")).rejects.toThrow(/seq/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("stops at the limit, reports exhausted, and the next pass finishes only that profile", async () => {
    const storedRows = new Map<string, string[]>([
      ["p1", ["!seq", "~change#change-1", "00000000000000000001"]],
      ["p2", ["!seq"]],
    ]);
    const send = vi.fn((command: unknown) => {
      if (command instanceof QueryCommand) {
        const profileId = String(command.input.ExpressionAttributeValues?.[":profileId"]);
        const limit = command.input.Limit ?? 100;
        const seqs = (storedRows.get(profileId) ?? []).slice(0, limit);
        return Promise.resolve({ Items: seqs.map((seq) => ({ profileId, seq })) });
      }
      if (command instanceof BatchWriteCommand) {
        for (const key of batchDeleteKeys(command)) {
          const profileId = String(key["profileId"]);
          const seq = String(key["seq"]);
          storedRows.set(
            profileId,
            (storedRows.get(profileId) ?? []).filter((value) => value !== seq),
          );
        }
        return Promise.resolve({});
      }
      return Promise.reject(new Error("unexpected command"));
    });

    const store = createStore(send);
    const firstPass = await store.purgeProfile("p1", { limit: 2 });

    expect(firstPass).toEqual({ status: "exhausted" });
    expect(storedRows.get("p1")).toEqual(["00000000000000000001"]);

    const secondPass = await store.purgeProfile("p1", { limit: 2 });

    expect(secondPass).toEqual({ status: "complete" });
    expect(storedRows.get("p1")).toEqual([]);
    expect(storedRows.get("p2")).toEqual(["!seq"]);
  });
});
