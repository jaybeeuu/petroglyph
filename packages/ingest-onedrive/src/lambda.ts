import { randomUUID } from "node:crypto";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import {
  consoleLogger,
  DynamoDBTokenStore,
  getProfile,
  listProfiles,
  OAuthTokenResolver,
  type Logger,
} from "@petroglyph/core";
import { DynamoDBEventLogWriter } from "@petroglyph/events";
import { S3StagedObjectStore } from "@petroglyph/staging-contracts";
import {
  createDeltaTriggerSend,
  deltaTriggerSchema,
  type DeltaTrigger,
} from "@petroglyph/contracts";
import { OAuthTokenClient } from "./tokens/token-client.js";
import { isAllowedGraphLink, MicrosoftGraphClient } from "./tokens/graph-client.js";
import { DynamoDBDeltaCursorStore } from "./delta/delta-cursor-store-ddb.js";
import { runDeltaSync, type DeltaSyncResult } from "./adapter/sync.js";

/**
 * The 6ra adapter lambda shell: one bell/Sync-Now message per connection →
 * resolve tokens → walk the delta → fetch+gate+land → emit to the event
 * log. Trigger messages are per-connection (FIFO MessageGroupId = the
 * connection key); racing bells collapse via FIFO dedupe at the enqueuer.
 * A failed walk or throw fails the message (SQS redelivers); an
 * unparseable trigger is poison — logged loudly, never retried.
 */
export function createAdapterHandler(deps: {
  runDelta: (trigger: DeltaTrigger) => Promise<DeltaSyncResult>;
  log?: Logger;
  graphBaseUrl?: string;
}): (event: SQSEvent) => Promise<SQSBatchResponse> {
  const log = deps.log ?? consoleLogger;
  return async (event) => {
    const graphBaseUrl = deps.graphBaseUrl ?? env("GRAPH_BASE_URL", DEFAULT_GRAPH_BASE_URL);
    const batchItemFailures: SQSBatchResponse["batchItemFailures"] = [];
    for (const message of event.Records) {
      let body: unknown;
      try {
        body = JSON.parse(message.body);
      } catch {
        log.error(`[adapter] invalid delta trigger messageId=${message.messageId}: invalid JSON`);
        continue;
      }
      const parsed = deltaTriggerSchema.safeParse(body);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((issue) => `${issue.path.map(String).join(".") || "(root)"}:${issue.code}`)
          .join(", ");
        log.error(`[adapter] invalid delta trigger messageId=${message.messageId}: ${issues}`);
        continue;
      }
      if (
        parsed.data.resumeLink !== undefined &&
        !isAllowedGraphLink(graphBaseUrl, parsed.data.resumeLink)
      ) {
        // A resume link outside the configured Graph origin is a poison bell:
        // log the message id and a fixed reason, never the link or its token.
        log.error(
          `[adapter] invalid delta trigger messageId=${message.messageId}: resumeLink is outside the configured Graph origin`,
        );
        continue;
      }
      try {
        const result = await deps.runDelta(parsed.data);
        logProgress(log, parsed.data, result);
        if (result.outcome === "failed") {
          batchItemFailures.push({ itemIdentifier: message.messageId });
        }
      } catch (error) {
        log.error(`[adapter] delta run failed: ${errorLabel(error)}`);
        batchItemFailures.push({ itemIdentifier: message.messageId });
      }
    }
    return { batchItemFailures };
  };
}

/**
 * The error's name only: a fetch or URL error's message can echo a raw resume
 * link carrying a Graph delta token, so never log its message or stack.
 */
function errorLabel(error: unknown): string {
  return error instanceof Error ? error.name : "unknown error";
}

/**
 * The per-bell progress line. A deferred walk, a failed walk and a walk that
 * reached the terminal change token all report the same numbers, because they
 * are the only per-invocation progress signal the adapter has: without them a
 * catch-up that stops advancing looks exactly like a healthy one. The counts
 * carry no token, resume link or secret — `pagesRemaining` is null when pages
 * remain, since Graph's delta reports no total.
 *
 * The level is the whole point of the line: a walk that reaches the terminal
 * token is the success case (INFO), a walk that stopped with pages left is
 * expected (WARN — count it, do not page on it), and only a failed walk earns
 * ERROR. Anything reading ERROR therefore means something broke.
 */
function logProgress(log: Logger, trigger: DeltaTrigger, result: DeltaSyncResult): void {
  const message = describeProgress(trigger, result);
  if (result.outcome === "failed") {
    log.error(message);
    return;
  }
  if (result.pagesRemaining === null) {
    log.warn(message);
    return;
  }
  log.info(message);
}

function describeProgress(trigger: DeltaTrigger, result: DeltaSyncResult): string {
  const remaining =
    result.pagesRemaining === null ? "more remain" : `${result.pagesRemaining} remaining`;
  return (
    `[adapter] delta run for ${trigger.userId}/${trigger.provider} ${result.outcome}: ` +
    `${result.pagesCompleted} page(s) completed, ${remaining}, ` +
    `${result.landed} landed, ${result.deleted} deleted, ${result.skipped} skipped`
  );
}

let cachedSsmClient: SSMClient | undefined;

function ssmClient(): SSMClient {
  cachedSsmClient ??= new SSMClient({});
  return cachedSsmClient;
}

let cachedDocClient: DynamoDBDocumentClient | undefined;

function docClient(): DynamoDBDocumentClient {
  cachedDocClient ??= DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return cachedDocClient;
}

let cachedSqsClient: SQSClient | undefined;

function sqsClient(): SQSClient {
  cachedSqsClient ??= new SQSClient({});
  return cachedSqsClient;
}

async function readSsmParameter(path: string): Promise<string> {
  const result = await ssmClient().send(
    new GetParameterCommand({ Name: path, WithDecryption: true }),
  );
  const value = result.Parameter?.Value;
  if (!value) {
    throw new Error(`SSM parameter not found: ${path}`);
  }
  return value;
}

function env(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

/**
 * Required configuration fails loudly at composition time — a missing table or
 * bucket names itself in the Error instead of silently defaulting to a table
 * whose key schema cannot serve the adapter's queries (petroglyph-j1gn.22).
 */
function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

const DEFAULT_GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0";
const DEFAULT_DRIVE_ROOT_DELTA_URL =
  "https://graph.microsoft.com/v1.0/me/drive/root/delta?$select=id,name,eTag,parentReference,file,folder,deleted";

export function buildDeltaRunner(
  deps: { log?: Logger } = {},
): (trigger: DeltaTrigger) => Promise<DeltaSyncResult> {
  const log = deps.log ?? consoleLogger;
  return async (trigger) => {
    const graphBaseUrl = env("GRAPH_BASE_URL", DEFAULT_GRAPH_BASE_URL);
    if (trigger.resumeLink !== undefined && !isAllowedGraphLink(graphBaseUrl, trigger.resumeLink)) {
      throw new Error("resumeLink is outside the configured Graph origin");
    }
    const connection = { userId: trigger.userId, provider: trigger.provider };
    const [clientId, clientSecret] = await Promise.all([
      readSsmParameter(
        env("ONEDRIVE_CLIENT_ID_SSM_PATH", "/petroglyph/production/onedrive/client-id"),
      ),
      readSsmParameter(
        env("ONEDRIVE_CLIENT_SECRET_SSM_PATH", "/petroglyph/production/onedrive/client-secret"),
      ),
    ]);
    const tokenClient = new OAuthTokenClient({ clientId, clientSecret });
    const deltaTriggerQueueUrl = requiredEnv("DELTA_TRIGGER_QUEUE_URL");
    const resolver = new OAuthTokenResolver({
      store: new DynamoDBTokenStore({
        client: docClient(),
        tableName: requiredEnv("TOKEN_VAULTS_TABLE"),
        log,
      }),
      now: () => Math.floor(Date.now() / 1000),
      requestTokens: (refreshToken) => tokenClient.requestTokens(refreshToken),
    });

    const syncProfilesTable = requiredEnv("SYNC_PROFILES_TABLE");
    const profiles = (await listProfiles(docClient(), syncProfilesTable, connection.userId))
      .filter((profile) => profile.enabled && profile.active)
      .filter(
        (profile) => trigger.profileId === undefined || profile.profileId === trigger.profileId,
      )
      .map((profile) => ({
        profileId: profile.profileId,
        rootPath: profile.sourceFolderPath,
        guard: {
          tableName: syncProfilesTable,
          userId: connection.userId,
          profileId: profile.profileId,
        },
      }));

    return runDeltaSync({
      client: new MicrosoftGraphClient({
        baseUrl: graphBaseUrl,
        resolveAccessToken: (options) =>
          resolver.resolveAccessToken(connection.userId, connection.provider, options),
      }),
      store: new S3StagedObjectStore({
        bucket: requiredEnv("STAGED_PDFS_BUCKET"),
        region: env("AWS_REGION", "eu-west-2"),
      }),
      eventLog: new DynamoDBEventLogWriter({
        client: docClient(),
        tableName: requiredEnv("EVENT_LOG_TABLE"),
      }),
      deltaCursorStore: new DynamoDBDeltaCursorStore({
        client: docClient(),
        tableName: requiredEnv("DELTA_CURSOR_TABLE"),
      }),
      connection,
      profiles,
      isProfileLive: async (guard) => {
        const profile = await getProfile(
          docClient(),
          guard.tableName,
          guard.userId,
          guard.profileId,
        );
        return profile !== null && profile.deletedAt === undefined;
      },
      initialUrl: env("GRAPH_DRIVE_ROOT_DELTA_URL", DEFAULT_DRIVE_ROOT_DELTA_URL),
      log,
      ...(trigger.resumeLink === undefined ? {} : { resumeLink: trigger.resumeLink }),
      requestContinuation: async (continuation) => {
        await sqsClient().send(
          new SendMessageCommand(
            createDeltaTriggerSend({
              queueUrl: deltaTriggerQueueUrl,
              bell: {
                userId: continuation.connection.userId,
                provider: continuation.connection.provider,
                profileId: continuation.profileId,
                ...(continuation.resumeLink === undefined
                  ? {}
                  : { resumeLink: continuation.resumeLink }),
              } satisfies DeltaTrigger,
              // A deferred continuation keeps the existing profileId:resumeLink
              // identity, so two sends of the same resume point collapse into
              // one bell. A not-yet-walked profile has no resume link yet, so
              // each hand-off is distinct rather than collapsing inside SQS's
              // five-minute window and losing a later change.
              dedupeIdentity:
                continuation.resumeLink === undefined
                  ? `${continuation.profileId}:pending:${randomUUID()}`
                  : `${continuation.profileId}:${continuation.resumeLink}`,
            }),
          ),
        );
      },
    });
  };
}

export const handler = (event: SQSEvent): Promise<SQSBatchResponse> =>
  createAdapterHandler({ runDelta: buildDeltaRunner() })(event);
