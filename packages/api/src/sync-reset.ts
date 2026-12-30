import { BatchWriteCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { defineEndpoint } from "@petroglyph/contracts/hono";
import { resetSync } from "@petroglyph/contracts/operations";
import { isConditionalCheckFailure, listProfiles } from "@petroglyph/core";
import type { AppContext } from "./auth-middleware.js";
import { docClient } from "./db.js";
import { syncProfilesTableName } from "./tables.js";

const BATCH_DELETE_LIMIT = 25;
const MAX_BATCH_DELETE_ATTEMPTS = 5;

interface FileRecordKey {
  profileId: string;
  fileId: string;
}

interface DynamoKey {
  [key: string]: unknown;
}

function fileRecordsTableName(): string {
  return process.env["FILE_RECORDS_TABLE"] ?? "petroglyph-file-records-default";
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function deltaCursorTableName(): string {
  return requiredEnv("DELTA_CURSOR_TABLE");
}

function parseFileRecordKeys(items: unknown[] | undefined): FileRecordKey[] {
  if (items === undefined) {
    return [];
  }

  return items.flatMap((item) => {
    const value = item as { [key: string]: unknown };

    if (
      typeof item !== "object" ||
      item === null ||
      Array.isArray(item) ||
      typeof value["profileId"] !== "string" ||
      typeof value["fileId"] !== "string"
    ) {
      return [];
    }

    return [{ profileId: value["profileId"], fileId: value["fileId"] }];
  });
}

function parseUnprocessedFileRecordKeys(
  unprocessedItems: unknown,
  tableName: string,
): FileRecordKey[] {
  if (
    typeof unprocessedItems !== "object" ||
    unprocessedItems === null ||
    Array.isArray(unprocessedItems)
  ) {
    return [];
  }

  const tableRequests = (unprocessedItems as { [key: string]: unknown })[tableName];
  if (!Array.isArray(tableRequests)) {
    return [];
  }

  return tableRequests.flatMap((tableRequest) => {
    if (typeof tableRequest !== "object" || tableRequest === null || Array.isArray(tableRequest)) {
      return [];
    }

    const deleteRequest = (tableRequest as { [key: string]: unknown })["DeleteRequest"];
    if (
      typeof deleteRequest !== "object" ||
      deleteRequest === null ||
      Array.isArray(deleteRequest)
    ) {
      return [];
    }

    const key = (deleteRequest as { [key: string]: unknown })["Key"];
    if (typeof key !== "object" || key === null || Array.isArray(key)) {
      return [];
    }

    const value = key as { [key: string]: unknown };
    if (typeof value["profileId"] !== "string" || typeof value["fileId"] !== "string") {
      return [];
    }

    return [{ profileId: value["profileId"], fileId: value["fileId"] }];
  });
}

/**
 * Clears only the legacy sync worker's `deltaToken`. The adapter owns
 * `deltaLink` and `updatedAt` on the same profileId row, so a reset must not
 * delete the row or write those attributes.
 */
async function deleteDeltaToken(profileId: string): Promise<void> {
  try {
    await docClient().send(
      new UpdateCommand({
        TableName: deltaCursorTableName(),
        Key: { profileId },
        UpdateExpression: "REMOVE deltaToken",
        ConditionExpression: "attribute_exists(deltaToken)",
      }),
    );
  } catch (error) {
    if (error instanceof Error && error.name === "ResourceNotFoundException") {
      return;
    }
    if (isConditionalCheckFailure(error)) {
      return;
    }

    throw error;
  }
}

async function deleteFileRecordBatch(fileRecordKeys: FileRecordKey[]): Promise<void> {
  const tableName = fileRecordsTableName();
  let pendingFileRecordKeys = fileRecordKeys;

  for (let attempt = 1; attempt <= MAX_BATCH_DELETE_ATTEMPTS; attempt += 1) {
    const result = await docClient().send(
      new BatchWriteCommand({
        RequestItems: {
          [tableName]: pendingFileRecordKeys.map((fileRecordKey) => ({
            DeleteRequest: {
              Key: fileRecordKey,
            },
          })),
        },
      }),
    );

    pendingFileRecordKeys = parseUnprocessedFileRecordKeys(result.UnprocessedItems, tableName);

    if (pendingFileRecordKeys.length === 0) {
      return;
    }
  }

  throw new Error(`Failed to delete file records after ${MAX_BATCH_DELETE_ATTEMPTS} attempts`);
}

async function deleteFileRecords(profileId: string): Promise<void> {
  let exclusiveStartKey: DynamoKey | undefined;

  do {
    const result = await docClient().send(
      new QueryCommand({
        TableName: fileRecordsTableName(),
        KeyConditionExpression: "profileId = :profileId",
        ExpressionAttributeValues: {
          ":profileId": profileId,
        },
        ...(exclusiveStartKey !== undefined && {
          ExclusiveStartKey: exclusiveStartKey,
        }),
      }),
    );

    const fileRecordKeys = parseFileRecordKeys(result.Items);
    for (let index = 0; index < fileRecordKeys.length; index += BATCH_DELETE_LIMIT) {
      const batch = fileRecordKeys.slice(index, index + BATCH_DELETE_LIMIT);
      await deleteFileRecordBatch(batch);
    }

    exclusiveStartKey = result.LastEvaluatedKey as DynamoKey | undefined;
  } while (exclusiveStartKey !== undefined);
}

export const resetSyncEndpoint = defineEndpoint(resetSync, async (input, c: AppContext) => {
  // Every profile owns its own delta token and file records, so a reset clears
  // the caller's profiles one by one. A user with no profile has nothing here.
  const profiles = await listProfiles(docClient(), syncProfilesTableName(), c.get("userId"));
  for (const profile of profiles) {
    await deleteDeltaToken(profile.profileId);
    await deleteFileRecords(profile.profileId);
  }

  return input.body.scope === "full" ? c.json({ resetToken: true }) : c.json({ resetToken: false });
});
