import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { DynamoDBStagedChangeLog, type ChangeLogDocumentClient } from "./change-log-ddb.js";
import type { StagedChangeInput } from "./change-log.js";

export type SendResult = Awaited<ReturnType<ChangeLogDocumentClient["send"]>>;
export type Send = (command: unknown) => Promise<SendResult>;

export type UnknownRecord = { [key: string]: unknown };

export function createChange(overrides: Partial<StagedChangeInput> = {}): StagedChangeInput {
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

export function createStore(send: Send): DynamoDBStagedChangeLog {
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

export function transactionCancelled(...codes: string[]): TransactionCanceledException {
  return new TransactionCanceledException({
    message: "Transaction cancelled",
    $metadata: {},
    CancellationReasons: codes.map((code) => ({ Code: code, Message: code })),
  });
}

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null;
}

export function recordProperty(record: UnknownRecord, key: string): UnknownRecord {
  const value = record[key];
  if (!isRecord(value)) {
    throw new Error(`expected ${key} to be an object`);
  }
  return value;
}

export function arrayProperty(record: UnknownRecord, key: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    throw new Error(`expected ${key} to be an array`);
  }
  return value;
}

/** The validated input of the command at `index` in a mocked client's calls. */
export function inputAt(send: { mock: { calls: unknown[][] } }, index: number): UnknownRecord {
  const call = send.mock.calls[index];
  if (call === undefined) {
    throw new Error(`expected command ${index}`);
  }
  const [command] = call;
  if (!isRecord(command) || !isRecord(command["input"])) {
    throw new Error(`expected command ${index} to carry an input`);
  }
  return command["input"];
}
