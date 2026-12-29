import { describe, expect, it, vi } from "vitest";
import { BatchWriteCommand } from "@aws-sdk/lib-dynamodb";
import {
  batchDeleteItems,
  type DynamoDBBatchWriteClient,
  type DynamoDBKey,
} from "./batch-delete-ddb.js";

function createKey(index: number): DynamoDBKey {
  return { profileId: "p1", seq: String(index).padStart(2, "0") };
}

function requestKeys(command: unknown): string[] {
  if (!(command instanceof BatchWriteCommand)) {
    throw new Error("expected a BatchWriteCommand");
  }
  const requestItems = command.input.RequestItems as unknown as {
    [table: string]: { DeleteRequest?: { Key?: { [attribute: string]: unknown } } }[];
  };
  const requests = requestItems["staged_changes"] ?? [];
  return requests.flatMap((request) => {
    const key = request.DeleteRequest?.Key?.["seq"];
    return typeof key === "string" ? [key] : [];
  });
}

describe("batchDeleteItems", () => {
  it("chunks deletes into requests of at most 25 keys", async () => {
    const sent: string[][] = [];
    const send = vi.fn((command: unknown) => {
      sent.push(requestKeys(command));
      return Promise.resolve({});
    });
    const client: DynamoDBBatchWriteClient = { send };

    await batchDeleteItems(
      client,
      "staged_changes",
      Array.from({ length: 26 }, (_, index) => createKey(index + 1)),
    );

    expect(sent.map((keys) => keys.length)).toEqual([25, 1]);
    expect(sent[0]?.[0]).toBe("01");
    expect(sent[1]).toEqual(["26"]);
  });

  it("retries only the unprocessed items until BatchWriteItem reports none left", async () => {
    const deleted: string[] = [];
    const send = vi
      .fn()
      .mockImplementationOnce((command: unknown) => {
        const keys = requestKeys(command);
        deleted.push(keys[0] ?? "");
        return Promise.resolve({
          UnprocessedItems: {
            staged_changes: (command as BatchWriteCommand).input.RequestItems?.["staged_changes"]
              ?.slice(1)
              .map((request) => ({ DeleteRequest: request.DeleteRequest ?? { Key: {} } })),
          },
        });
      })
      .mockImplementationOnce((command: unknown) => {
        deleted.push(...requestKeys(command));
        return Promise.resolve({});
      });
    const client: DynamoDBBatchWriteClient = { send };
    const delay = vi.fn().mockResolvedValue(undefined);

    await batchDeleteItems(client, "staged_changes", [createKey(1), createKey(2), createKey(3)], {
      delay,
    });

    expect(deleted).toEqual(["01", "02", "03"]);
    expect(requestKeys(send.mock.calls[1]?.[0])).toEqual(["02", "03"]);
    expect(delay).toHaveBeenCalledTimes(1);
  });

  it("throws when UnprocessedItems remains after the configured attempts", async () => {
    const send = vi.fn((command: BatchWriteCommand) =>
      Promise.resolve({ UnprocessedItems: command.input.RequestItems }),
    );
    const client: DynamoDBBatchWriteClient = { send };

    await expect(
      batchDeleteItems(client, "staged_changes", [createKey(1)], {
        maxUnprocessedAttempts: 2,
        delay: () => Promise.resolve(),
      }),
    ).rejects.toThrow(/unprocessed items/);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
