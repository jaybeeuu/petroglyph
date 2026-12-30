import { ResourceNotFoundException } from "@aws-sdk/client-dynamodb";
import { BatchWriteCommand, DeleteCommand, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const mockDbSend = vi.hoisted(() => vi.fn());

vi.mock("./db.js", () => ({
  docClient: () => ({ send: mockDbSend }),
}));

import { createApp } from "./app.js";
import { resetKeyCache } from "./jwt.js";

const app = createApp();

const FILE_RECORDS_TABLE = "petroglyph-file-records-test";
const DELTA_TOKENS_TABLE = "petroglyph-delta-tokens-test";
const SYNC_PROFILES_TABLE = "petroglyph-sync-profiles-test";

const PROFILE_ONE = "b6f1c0de-0000-4000-8000-000000000001";
const PROFILE_TWO = "b6f1c0de-0000-4000-8000-000000000002";

const fileRecordQueryValuesSchema = z.object({ ":profileId": z.string() });

interface ProfileRow {
  profileId: string;
  userId: string;
  deletedAt?: string;
  enabled?: boolean;
}

function makeProfile(row: ProfileRow): object {
  return {
    profileId: row.profileId,
    userId: row.userId,
    name: `profile ${row.profileId}`,
    sourceFolderPath: "docs",
    pollingIntervalMinutes: 5,
    enabled: row.enabled ?? true,
    createdAt: "2026-11-15T00:00:00.000Z",
    updatedAt: "2026-11-15T00:00:00.000Z",
    ...(row.deletedAt === undefined ? {} : { deletedAt: row.deletedAt }),
  };
}

describe("POST /profiles/{id}/sync/reset", () => {
  let privateKey: CryptoKey;
  let publicKeyPem: string;

  beforeAll(async () => {
    const keyPair = await generateKeyPair("RS256");
    privateKey = keyPair.privateKey as CryptoKey;
    publicKeyPem = await exportSPKI(keyPair.publicKey);
  });

  beforeEach(() => {
    vi.stubEnv("FILE_RECORDS_TABLE", FILE_RECORDS_TABLE);
    vi.stubEnv("DELTA_CURSOR_TABLE", DELTA_TOKENS_TABLE);
    vi.stubEnv("SYNC_PROFILES_TABLE", SYNC_PROFILES_TABLE);
    vi.stubEnv("JWT_PUBLIC_KEY", publicKeyPem);
    mockDbSend.mockReset();
    resetKeyCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetKeyCache();
  });

  async function makeToken(userId = "user-42", username = "octocat"): Promise<string> {
    return new SignJWT({ username })
      .setProtectedHeader({ alg: "RS256" })
      .setSubject(userId)
      .setIssuer("petroglyph-api")
      .setAudience("petroglyph-plugin")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);
  }

  async function postReset(profileId = PROFILE_ONE, userId = "user-42"): Promise<Response> {
    const token = await makeToken(userId);

    return app.request(`/profiles/${profileId}/sync/reset`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  /**
   * Answers the three tables a reset reads or deletes from: the named profile
   * row, that profile's file records, and its delta cursor row.
   */
  function mockTables(options: {
    profiles: ProfileRow[];
    fileRecordIds?: { [profileId: string]: string[] };
    batchWriteResponses?: object[];
    deltaCursorDeleteError?: Error;
  }): void {
    const {
      profiles,
      fileRecordIds = {},
      batchWriteResponses = [],
      deltaCursorDeleteError,
    } = options;

    mockDbSend.mockImplementation((command: unknown) => {
      if (command instanceof GetCommand) {
        if (command.input.TableName !== SYNC_PROFILES_TABLE) {
          return Promise.resolve({});
        }
        const key: { [attribute: string]: unknown } = command.input.Key ?? {};
        const found = profiles.find(
          (row) => row.profileId === key["profileId"] && row.userId === key["userId"],
        );
        return Promise.resolve(found === undefined ? {} : { Item: makeProfile(found) });
      }

      if (command instanceof QueryCommand) {
        if (command.input.TableName !== FILE_RECORDS_TABLE) {
          return Promise.reject(new Error(`unexpected query: ${String(command.input.TableName)}`));
        }
        const parsedValues = fileRecordQueryValuesSchema.safeParse(
          command.input.ExpressionAttributeValues,
        );
        if (!parsedValues.success) {
          return Promise.reject(new Error("file records query without a profile id"));
        }
        const profileId = parsedValues.data[":profileId"];
        return Promise.resolve({
          Items: (fileRecordIds[profileId] ?? []).map((fileId) => ({ profileId, fileId })),
        });
      }

      if (command instanceof BatchWriteCommand) {
        return Promise.resolve(batchWriteResponses.shift() ?? {});
      }

      if (
        command instanceof DeleteCommand &&
        command.input.TableName === DELTA_TOKENS_TABLE &&
        deltaCursorDeleteError !== undefined
      ) {
        return Promise.reject(deltaCursorDeleteError);
      }

      return Promise.resolve({});
    });
  }

  function deltaCursorDeletes(): DeleteCommand[] {
    const commands: DeleteCommand[] = [];
    for (const [command] of mockDbSend.mock.calls) {
      if (command instanceof DeleteCommand && command.input.TableName === DELTA_TOKENS_TABLE) {
        commands.push(command);
      }
    }
    return commands;
  }

  function fileRecordBatches(): BatchWriteCommand[] {
    const commands: BatchWriteCommand[] = [];
    for (const [command] of mockDbSend.mock.calls) {
      if (command instanceof BatchWriteCommand) commands.push(command);
    }
    return commands;
  }

  it("deletes only the named profile's delta cursor and file records and answers 200 with no body", async () => {
    mockTables({
      profiles: [
        { profileId: PROFILE_ONE, userId: "user-42" },
        { profileId: PROFILE_TWO, userId: "user-42" },
      ],
      fileRecordIds: {
        [PROFILE_ONE]: ["file-1", "file-2"],
        [PROFILE_TWO]: ["file-3"],
      },
    });

    const response = await postReset(PROFILE_ONE);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");

    const deletes = deltaCursorDeletes();
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.input).toMatchObject({
      TableName: DELTA_TOKENS_TABLE,
      Key: { profileId: PROFILE_ONE },
    });
    expect(deletes[0]?.input.ConditionExpression).toBeUndefined();

    const batches = fileRecordBatches();
    expect(batches).toHaveLength(1);
    expect(batches[0]?.input.RequestItems?.[FILE_RECORDS_TABLE]).toEqual([
      { DeleteRequest: { Key: { profileId: PROFILE_ONE, fileId: "file-1" } } },
      { DeleteRequest: { Key: { profileId: PROFILE_ONE, fileId: "file-2" } } },
    ]);
  });

  it("retries unprocessed file record deletes", async () => {
    mockTables({
      profiles: [{ profileId: PROFILE_ONE, userId: "user-42" }],
      fileRecordIds: { [PROFILE_ONE]: ["file-1"] },
      batchWriteResponses: [
        {
          UnprocessedItems: {
            [FILE_RECORDS_TABLE]: [
              { DeleteRequest: { Key: { profileId: PROFILE_ONE, fileId: "file-1" } } },
            ],
          },
        },
        {},
      ],
    });

    const response = await postReset(PROFILE_ONE);

    expect(response.status).toBe(200);
    const batches = fileRecordBatches();
    expect(batches.map((command) => command.input.RequestItems?.[FILE_RECORDS_TABLE])).toEqual([
      [{ DeleteRequest: { Key: { profileId: PROFILE_ONE, fileId: "file-1" } } }],
      [{ DeleteRequest: { Key: { profileId: PROFILE_ONE, fileId: "file-1" } } }],
    ]);
  });

  it("returns 404 for an unknown profile and deletes nothing", async () => {
    mockTables({
      profiles: [{ profileId: PROFILE_TWO, userId: "user-42" }],
    });

    const response = await postReset(PROFILE_ONE);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Profile not found" });
    expect(deltaCursorDeletes()).toHaveLength(0);
    expect(fileRecordBatches()).toHaveLength(0);
  });

  it("returns 404 for a profile owned by another user and deletes nothing", async () => {
    mockTables({
      profiles: [{ profileId: PROFILE_ONE, userId: "user-99" }],
      fileRecordIds: { [PROFILE_ONE]: ["file-1"] },
    });

    const response = await postReset(PROFILE_ONE, "user-42");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Profile not found" });
    expect(deltaCursorDeletes()).toHaveLength(0);
    expect(fileRecordBatches()).toHaveLength(0);
  });

  it("returns 410 for a soft-deleted profile and deletes nothing", async () => {
    mockTables({
      profiles: [
        { profileId: PROFILE_ONE, userId: "user-42", deletedAt: "2026-11-20T00:00:00.000Z" },
      ],
      fileRecordIds: { [PROFILE_ONE]: ["file-1"] },
    });

    const response = await postReset(PROFILE_ONE);

    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ error: "This profile has been deleted." });
    expect(deltaCursorDeletes()).toHaveLength(0);
    expect(fileRecordBatches()).toHaveLength(0);
  });

  it("resets a disabled profile", async () => {
    mockTables({
      profiles: [{ profileId: PROFILE_ONE, userId: "user-42", enabled: false }],
      fileRecordIds: { [PROFILE_ONE]: ["file-1"] },
    });

    const response = await postReset(PROFILE_ONE);

    expect(response.status).toBe(200);
    expect(deltaCursorDeletes()).toHaveLength(1);
    expect(fileRecordBatches()).toHaveLength(1);
  });

  it("succeeds when the delta cursor row is already absent", async () => {
    mockTables({
      profiles: [{ profileId: PROFILE_ONE, userId: "user-42" }],
    });

    const response = await postReset(PROFILE_ONE);

    expect(response.status).toBe(200);
    expect(deltaCursorDeletes()).toHaveLength(1);
  });

  it("succeeds when the delta-cursor table is gone", async () => {
    mockTables({
      profiles: [{ profileId: PROFILE_ONE, userId: "user-42" }],
      deltaCursorDeleteError: new ResourceNotFoundException({
        message: "The table is not found",
        $metadata: {},
      }),
    });

    const response = await postReset(PROFILE_ONE);

    expect(response.status).toBe(200);
    expect(deltaCursorDeletes()).toHaveLength(1);
  });
});
