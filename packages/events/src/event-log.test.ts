import { describe, expect, it, vi } from "vitest";
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { PutCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import {
  DynamoDBEventLogWriter,
  type ConditionCheckDescriptor,
  type EventLogDocumentClient,
} from "./event-log.js";
import type { CloudEvent } from "./cloud-event.js";

const stagedEvent: CloudEvent<{ profileId: string }> = {
  specversion: "1.0",
  id: "75bcad3e-9e61-4f2e-9f4d-1f48f723c186",
  source: "onedrive://profiles/p1",
  type: "petroglyph.file.staged",
  time: "2026-09-03T12:00:00Z",
  datacontenttype: "application/json",
  dataschema: "https://schemas.petroglyph.dev/file-staged/v1.json",
  data: { profileId: "p1" },
};

type SentCommand = PutCommand | TransactWriteCommand;
type Send = (command: SentCommand) => Promise<unknown>;

function createWriter(send: Send | ReturnType<typeof vi.fn<Send>>): DynamoDBEventLogWriter {
  const client: EventLogDocumentClient = { send };
  return new DynamoDBEventLogWriter({
    client,
    tableName: "petroglyph-event-log",
  });
}

function sentCommand(send: ReturnType<typeof vi.fn<Send>>, index: number): SentCommand {
  const command = send.mock.calls[index]?.[0];
  if (command === undefined) {
    throw new Error(`expected command ${index}`);
  }
  return command;
}

describe("DynamoDBEventLogWriter", () => {
  it("stores the document keyed on source+id with a put-if-absent condition", async () => {
    const send = vi.fn<Send>().mockResolvedValue({});

    const written = await createWriter(send).putIfAbsent(stagedEvent);

    expect(written).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const command = sentCommand(send, 0);
    expect(command).toBeInstanceOf(PutCommand);
    if (!(command instanceof PutCommand)) {
      throw new Error("expected a put command");
    }
    expect(command.input).toMatchObject({
      TableName: "petroglyph-event-log",
      Item: {
        source: "onedrive://profiles/p1",
        id: "75bcad3e-9e61-4f2e-9f4d-1f48f723c186",
      },
      ConditionExpression: "attribute_not_exists(#source) AND attribute_not_exists(#id)",
    });
    expect(JSON.parse(String(command.input.Item?.["doc"]))).toEqual(stagedEvent);
  });

  it("reports false when the condition fails (duplicate source+id already logged)", async () => {
    const conditionalFailure = Object.assign(new Error("The conditional request failed"), {
      name: "ConditionalCheckFailedException",
    });
    const send = vi.fn<Send>().mockRejectedValue(conditionalFailure);

    const written = await createWriter(send).putIfAbsent(stagedEvent);

    expect(written).toBe(false);
  });

  it("rethrows non-condition failures", async () => {
    const send = vi.fn<Send>().mockRejectedValue(new Error("boom"));

    await expect(createWriter(send).putIfAbsent(stagedEvent)).rejects.toThrow("boom");
  });

  it("commits the row under the caller-supplied condition check descriptor", async () => {
    const send = vi.fn<Send>().mockResolvedValue({});
    const conditionCheck: ConditionCheckDescriptor = {
      tableName: "petroglyph-sync-profiles",
      key: { userId: "user-1", profileId: "p1" },
      conditionExpression: "attribute_exists(userId) AND attribute_not_exists(deletedAt)",
    };

    const result = await createWriter(send).putIfAbsent(stagedEvent, conditionCheck);

    expect(result).toBe(true);
    const command = sentCommand(send, 0);
    expect(command).toBeInstanceOf(TransactWriteCommand);
    if (!(command instanceof TransactWriteCommand)) {
      throw new Error("expected a transact write command");
    }
    expect(command.input.TransactItems?.[0]).toEqual({
      ConditionCheck: {
        TableName: "petroglyph-sync-profiles",
        Key: { userId: "user-1", profileId: "p1" },
        ConditionExpression: "attribute_exists(userId) AND attribute_not_exists(deletedAt)",
      },
    });
    expect(command.input.TransactItems?.[1]?.Put).toMatchObject({
      TableName: "petroglyph-event-log",
      ConditionExpression: "attribute_not_exists(#source) AND attribute_not_exists(#id)",
    });
  });

  it("reports condition-failed when the supplied condition check fails", async () => {
    const send = vi.fn<Send>().mockRejectedValue(
      new TransactionCanceledException({
        message: "Transaction cancelled",
        $metadata: {},
        CancellationReasons: [{ Code: "ConditionalCheckFailed" }, { Code: "None" }],
      }),
    );

    const result = await createWriter(send).putIfAbsent(stagedEvent, {
      tableName: "petroglyph-sync-profiles",
      key: { userId: "user-1", profileId: "p1" },
      conditionExpression: "attribute_exists(userId) AND attribute_not_exists(deletedAt)",
    });

    expect(result).toBe("condition-failed");
  });

  it("reports false when the guarded put condition fails as a duplicate", async () => {
    const send = vi.fn<Send>().mockRejectedValue(
      new TransactionCanceledException({
        message: "Transaction cancelled",
        $metadata: {},
        CancellationReasons: [{ Code: "None" }, { Code: "ConditionalCheckFailed" }],
      }),
    );

    const result = await createWriter(send).putIfAbsent(stagedEvent, {
      tableName: "petroglyph-sync-profiles",
      key: { userId: "user-1", profileId: "p1" },
      conditionExpression: "attribute_exists(userId) AND attribute_not_exists(deletedAt)",
    });

    expect(result).toBe(false);
  });
});
