import { describe, expect, it, vi } from "vitest";
import { BatchWriteCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoDBEventLogPurger, type EventLogPurgeDocumentClient } from "./event-log-purge-ddb.js";

function createStore(
  send: ReturnType<typeof vi.fn<EventLogPurgeDocumentClient["send"]>>,
): DynamoDBEventLogPurger {
  return new DynamoDBEventLogPurger({ client: { send }, tableName: "petroglyph-event-log" });
}

function batchDeleteRows(command: BatchWriteCommand): { source: string; id: string }[] {
  const requests = command.input.RequestItems?.["petroglyph-event-log"] ?? [];
  return requests.flatMap((request) => {
    const key = request.DeleteRequest?.Key;
    if (key === undefined) {
      return [];
    }
    return [{ source: String(key["source"]), id: String(key["id"]) }];
  });
}

describe("DynamoDBEventLogPurger", () => {
  it("queries the source partition strongly consistently and batch-deletes the rows", async () => {
    const send = vi
      .fn<EventLogPurgeDocumentClient["send"]>()
      .mockResolvedValueOnce({
        Items: [
          { source: "onedrive://profiles/p1", id: "event-1" },
          { source: "onedrive://profiles/p1", id: "event-2" },
        ],
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Items: [] });

    const outcome = await createStore(send).deleteBySource("onedrive://profiles/p1");

    expect(outcome).toEqual({ status: "complete" });
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      input: {
        TableName: "petroglyph-event-log",
        KeyConditionExpression: "#source = :source",
        ExpressionAttributeNames: { "#source": "source", "#id": "id" },
        ExpressionAttributeValues: { ":source": "onedrive://profiles/p1" },
        ProjectionExpression: "#source, #id",
        ConsistentRead: true,
      },
    });
    const deleteCommand = send.mock.calls[1]?.[0];
    if (!(deleteCommand instanceof BatchWriteCommand)) {
      throw new Error("expected a BatchWriteCommand");
    }
    expect(batchDeleteRows(deleteCommand)).toEqual([
      { source: "onedrive://profiles/p1", id: "event-1" },
      { source: "onedrive://profiles/p1", id: "event-2" },
    ]);
  });

  it("stops at the limit, reports exhausted, and the next pass finishes the partition", async () => {
    const storedRows = new Map<string, string[]>([
      ["onedrive://profiles/p1", ["event-1", "event-2", "event-3"]],
      ["onedrive://profiles/p2", ["event-9"]],
    ]);
    const send = vi.fn<EventLogPurgeDocumentClient["send"]>().mockImplementation((command) => {
      if (command instanceof QueryCommand) {
        const source = String(command.input.ExpressionAttributeValues?.[":source"]);
        const limit = command.input.Limit ?? 1000;
        const ids = (storedRows.get(source) ?? []).slice(0, limit);
        return Promise.resolve({
          Items: ids.map((id) => ({ source, id })),
        });
      }
      if (command instanceof BatchWriteCommand) {
        for (const row of batchDeleteRows(command)) {
          storedRows.set(
            row.source,
            (storedRows.get(row.source) ?? []).filter((id) => id !== row.id),
          );
        }
        return Promise.resolve({});
      }
      return Promise.reject(new Error("unexpected command"));
    });

    const store = createStore(send);
    const firstPass = await store.deleteBySource("onedrive://profiles/p1", { limit: 2 });

    expect(firstPass).toEqual({ status: "exhausted" });
    expect(storedRows.get("onedrive://profiles/p1")).toEqual(["event-3"]);

    const secondPass = await store.deleteBySource("onedrive://profiles/p1", { limit: 2 });

    expect(secondPass).toEqual({ status: "complete" });
    expect(storedRows.get("onedrive://profiles/p1")).toEqual([]);
    expect(storedRows.get("onedrive://profiles/p2")).toEqual(["event-9"]);
  });
});
