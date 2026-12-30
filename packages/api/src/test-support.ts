import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import type { SyncProfile } from "@petroglyph/core";

type StoredRow = { [attribute: string]: unknown };

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

interface TableConfig {
  partitionKey: string;
  sortKey?: string;
}

type CommandInterceptor = (command: unknown, table: InMemoryDynamo) => void;

function createConditionalCheckFailure(): Error {
  return Object.assign(new Error("The conditional request failed"), {
    name: "ConditionalCheckFailedException",
  });
}

/**
 * A small DynamoDB document-client double for the API unit tests. It stores
 * rows per configured key and evaluates the conditions and update expressions
 * the real adapters send, so tests exercise the real core profile behaviour.
 */
export class InMemoryDynamo {
  readonly #tables: { [tableName: string]: TableConfig };
  readonly #rows = new Map<string, Map<string, StoredRow>>();
  #interceptor: CommandInterceptor | undefined;

  constructor(tables: { [tableName: string]: TableConfig }) {
    this.#tables = tables;
    for (const tableName of Object.keys(tables)) {
      this.#rows.set(tableName, new Map());
    }
  }

  seed(tableName: string, item: StoredRow): void {
    this.#tableRows(tableName).set(this.#key(tableName, item), { ...item });
  }

  getRow(tableName: string, key: StoredRow): StoredRow | undefined {
    const row = this.#tableRows(tableName).get(this.#key(tableName, key));
    return row === undefined ? undefined : { ...row };
  }

  rows(tableName: string): StoredRow[] {
    return [...this.#tableRows(tableName).values()].map((row) => ({ ...row }));
  }

  deleteRow(tableName: string, key: StoredRow): void {
    this.#tableRows(tableName).delete(this.#key(tableName, key));
  }

  updateRow(tableName: string, key: StoredRow, patch: StoredRow): void {
    const storageKey = this.#key(tableName, key);
    const row = this.#tableRows(tableName).get(storageKey);
    if (row === undefined) {
      throw new Error(`No row in ${tableName} for ${JSON.stringify(key)}`);
    }
    this.#tableRows(tableName).set(storageKey, { ...row, ...patch });
  }

  intercept(interceptor: CommandInterceptor | undefined): void {
    this.#interceptor = interceptor;
  }

  async send(command: unknown): Promise<{
    Item?: StoredRow;
    Items?: StoredRow[];
    LastEvaluatedKey?: StoredRow;
  }> {
    await Promise.resolve();
    this.#interceptor?.(command, this);

    if (command instanceof GetCommand) {
      const tableName = command.input.TableName ?? "";
      const row = this.#getByKey(tableName, command.input.Key);
      return row === undefined ? {} : { Item: row };
    }

    if (command instanceof PutCommand) {
      const tableName = command.input.TableName ?? "";
      const item = command.input.Item;
      if (item === undefined) {
        throw new Error("PutCommand carried no Item");
      }
      this.seed(tableName, item);
      return {};
    }

    if (command instanceof DeleteCommand) {
      const tableName = command.input.TableName ?? "";
      this.#tableRows(tableName).delete(this.#key(tableName, command.input.Key ?? {}));
      return {};
    }

    if (command instanceof QueryCommand) {
      const tableName = command.input.TableName ?? "";
      const config = this.#tableConfig(tableName);
      const input = command.input;
      const match = /(\w+)\s*=\s*(:\w+)/.exec(input.KeyConditionExpression ?? "");
      if (match === null) {
        throw new Error(`Unexpected key condition ${String(input.KeyConditionExpression)}`);
      }
      const attribute = match[1] ?? "";
      const placeholder = match[2] ?? "";
      const expected: unknown = input.ExpressionAttributeValues?.[placeholder];
      const sortKey = config.sortKey;
      const rows = [...this.#tableRows(tableName).values()]
        .filter((row) => row[attribute] === expected)
        .filter((row) => this.#conditionHolds(input.FilterExpression, row, input))
        .sort((left, right) =>
          sortKey === undefined
            ? 0
            : stringValue(left[sortKey]).localeCompare(stringValue(right[sortKey])),
        );
      return { Items: rows.map((row) => ({ ...row })) };
    }

    if (command instanceof UpdateCommand) {
      const tableName = command.input.TableName ?? "";
      const key = command.input.Key ?? {};
      const storageKey = this.#key(tableName, key);
      const row = this.#tableRows(tableName).get(storageKey);
      if (!this.#conditionHolds(command.input.ConditionExpression, row, command.input)) {
        throw createConditionalCheckFailure();
      }
      if (row === undefined) {
        throw new Error("An update without a stored row should have failed its condition");
      }
      this.#applyUpdate(row, command);
      return {};
    }

    throw new Error(`Unsupported command in test double: ${String(command)}`);
  }

  #tableConfig(tableName: string): TableConfig {
    const config = this.#tables[tableName];
    if (config === undefined) {
      throw new Error(`No table config for ${tableName}`);
    }
    return config;
  }

  #tableRows(tableName: string): Map<string, StoredRow> {
    const rows = this.#rows.get(tableName);
    if (rows === undefined) {
      throw new Error(`No table config for ${tableName}`);
    }
    return rows;
  }

  #key(tableName: string, item: StoredRow): string {
    const config = this.#tableConfig(tableName);
    const parts = [item[config.partitionKey]];
    if (config.sortKey !== undefined) {
      parts.push(item[config.sortKey]);
    }
    return JSON.stringify(parts);
  }

  #getByKey(tableName: string, key: StoredRow | undefined): StoredRow | undefined {
    if (key === undefined) {
      return undefined;
    }
    const row = this.#tableRows(tableName).get(this.#key(tableName, key));
    return row === undefined ? undefined : { ...row };
  }

  #conditionHolds(
    expression: string | undefined,
    row: StoredRow | undefined,
    input: {
      ExpressionAttributeNames?: { [placeholder: string]: string } | undefined;
    },
  ): boolean {
    if (expression === undefined) {
      return true;
    }
    const names = input.ExpressionAttributeNames ?? {};
    for (const match of expression.matchAll(
      /(attribute_exists|attribute_not_exists)\(([^)]+)\)/g,
    )) {
      const predicate = match[1];
      const rawAttribute = match[2] ?? "";
      const attribute = names[rawAttribute] ?? rawAttribute;
      const present = row !== undefined && row[attribute] !== undefined;
      if (predicate === "attribute_exists" && !present) return false;
      if (predicate === "attribute_not_exists" && present) return false;
    }
    return true;
  }

  #applyUpdate(row: StoredRow, command: UpdateCommand): void {
    const expression = command.input.UpdateExpression ?? "";
    const names = command.input.ExpressionAttributeNames ?? {};
    const values = command.input.ExpressionAttributeValues ?? {};
    const resolveName = (placeholder: string): string => names[placeholder] ?? placeholder;

    const setMatch = /SET\s+(.+?)(?=\s+REMOVE\b|$)/.exec(expression);
    if (setMatch !== null) {
      for (const assignment of (setMatch[1] ?? "").split(",")) {
        const [namePart, valuePart] = assignment.split("=").map((part) => part.trim());
        if (namePart === undefined || valuePart === undefined) {
          throw new Error(`Unexpected SET assignment ${assignment}`);
        }
        row[resolveName(namePart)] = values[valuePart];
      }
    }

    const removeMatch = /REMOVE\s+(.+?)(?=\s+SET\b|$)/.exec(expression);
    if (removeMatch !== null) {
      for (const namePart of (removeMatch[1] ?? "").split(",")) {
        Reflect.deleteProperty(row, resolveName(namePart.trim()));
      }
    }
  }
}

export function createSyncProfile(overrides: Partial<SyncProfile> = {}): SyncProfile {
  return {
    profileId: "profile-1",
    userId: "user-42",
    name: "My Profile",
    sourceFolderPath: "source",
    pollingIntervalMinutes: 5,
    enabled: true,
    active: false,
    initialSyncEnabled: true,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/** A per-test RS256 signer so suites share the JWT shape but not mutable key state. */
export async function createTestAuth(): Promise<{
  publicKeyPem: string;
  makeToken: (options?: { userId?: string; username?: string }) => Promise<string>;
}> {
  const keyPair = await generateKeyPair("RS256");
  const privateKey = keyPair.privateKey as CryptoKey;
  const publicKeyPem = await exportSPKI(keyPair.publicKey);
  return {
    publicKeyPem,
    makeToken: ({ userId = "user-42", username = "octocat" } = {}) =>
      new SignJWT({ username })
        .setProtectedHeader({ alg: "RS256" })
        .setSubject(userId)
        .setIssuer("petroglyph-api")
        .setAudience("petroglyph-plugin")
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(privateKey),
  };
}
