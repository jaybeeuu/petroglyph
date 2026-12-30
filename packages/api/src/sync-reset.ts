import { BatchWriteCommand, DeleteCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { defineEndpoint } from "@petroglyph/contracts/hono";
import { resetSync } from "@petroglyph/contracts/operations";
import { getProfile, isDeletedProfile } from "@petroglyph/core";
import { z } from "zod";
import type { AppContext } from "./auth-middleware.js";
import { docClient } from "./db.js";
import { syncProfilesTableName } from "./tables.js";

const BATCH_DELETE_LIMIT = 25;
const MAX_BATCH_DELETE_ATTEMPTS = 5;

const fileRecordKeySchema = z.object({
  profileId: z.string().min(1),
  fileId: z.string().min(1),
});

type FileRecordKey = z.infer<typeof fileRecordKeySchema>;

const unprocessedDeleteRequestSchema = z.object({
  DeleteRequest: z.object({
    Key: fileRecordKeySchema,
  }),
});

const unprocessedTableRequestsSchema = z.record(z.string(), z.array(z.unknown()));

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
    const parsed = fileRecordKeySchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

function parseUnprocessedFileRecordKeys(
  unprocessedItems: unknown,
  tableName: string,
): FileRecordKey[] {
  const parsedTableRequests = unprocessedTableRequestsSchema.safeParse(unprocessedItems);
  if (!parsedTableRequests.success) {
    return [];
  }

  const tableRequests = parsedTableRequests.data[tableName] ?? [];
  return tableRequests.flatMap((tableRequest) => {
    const parsedRequest = unprocessedDeleteRequestSchema.safeParse(tableRequest);
    return parsedRequest.success ? [parsedRequest.data.DeleteRequest.Key] : [];
  });
}

/**
 * Deletes the profile's adapter delta cursor so the next walk starts from
 * scratch. The adapter owns the `delta_tokens` row (`deltaLink` and
 * `updatedAt`), and the profile-scoped reset is the explicit reset path that
 * removes it. Deleting a missing row is a successful no-op.
 */
async function deleteDeltaCursor(profileId: string): Promise<void> {
  try {
    await docClient().send(
      new DeleteCommand({
        TableName: deltaCursorTableName(),
        Key: { profileId },
      }),
    );
  } catch (error) {
    if (error instanceof Error && error.name === "ResourceNotFoundException") {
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
  const userId = c.get("userId");
  const profile = await getProfile(docClient(), syncProfilesTableName(), userId, input.params.id);
  if (profile === null || profile.userId !== userId) {
    return c.json({ error: "Profile not found" }, 404);
  }
  if (isDeletedProfile(profile)) {
    return c.json({ error: "This profile has been deleted." }, 410);
  }

  // The profile owns its delta cursor and file records, and nothing else is
  // touched. Resetting a disabled profile is allowed: it only clears state.
  await deleteDeltaCursor(profile.profileId);
  await deleteFileRecords(profile.profileId);

  return new Response(null, { status: 200 });
});
