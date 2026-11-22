import { getProfile } from "@petroglyph/core";
import {
  DynamoDBStagedChangeLog,
  DynamoDBStagedIndexStore,
  S3StagedObjectStore,
} from "@petroglyph/staging-contracts";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { handle } from "hono/aws-lambda";
import { createFilesRouter } from "./app.js";
import { authMiddleware } from "./auth-middleware.js";
import { docClient } from "./db.js";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} env var not set`);
  }
  return value;
}

function fileRecordsTableName(): string {
  return process.env["FILE_RECORDS_TABLE"] ?? "petroglyph-file-records-default";
}

function stagedChangesTableName(): string {
  return requiredEnv("STAGED_CHANGES_TABLE");
}

function syncProfilesTableName(): string {
  return process.env["SYNC_PROFILES_TABLE"] ?? "petroglyph-sync-profiles-default";
}

function stagedBucketName(): string {
  const bucket = process.env["STAGED_PDFS_BUCKET"];
  if (bucket === undefined || bucket === "") {
    throw new Error("STAGED_PDFS_BUCKET env var not set");
  }
  return bucket;
}

/**
 * The staging delivery lambda (6ra.5.2.4): the plugin's ONLY file-flow
 * surface, wired to the staging index + S3. Auth is layer-1 identity
 * deferred as-is (GitHub JWT); the router is pure — env-built deps here.
 */
export function createApp(): Hono {
  const app = new Hono();
  app.use(
    "*",
    cors({
      origin: ["app://obsidian.md", "capacitor://localhost", "http://localhost"],
      allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      allowHeaders: ["Authorization", "Content-Type"],
    }),
  );
  app.use("/profiles/*", authMiddleware);

  app.route(
    "/",
    createFilesRouter({
      index: new DynamoDBStagedIndexStore({
        client: docClient(),
        tableName: fileRecordsTableName(),
      }),
      changeLog: new DynamoDBStagedChangeLog({
        client: docClient(),
        tableName: stagedChangesTableName(),
      }),
      objectStore: new S3StagedObjectStore({
        bucket: stagedBucketName(),
        region: process.env["AWS_REGION"] ?? "eu-west-2",
      }),
      readProfile: (userId, profileId) =>
        getProfile(docClient(), syncProfilesTableName(), userId, profileId),
    }),
  );
  return app;
}

let cachedHandler: ReturnType<typeof handle> | undefined;

/**
 * Lambda entrypoint. The app is built on first invocation, so missing
 * configuration fails fast at cold start without breaking imports of the
 * factory (tests build the app after stubbing env).
 */
export const handler: ReturnType<typeof handle> = (event, lambdaContext) => {
  cachedHandler ??= handle(createApp());
  return cachedHandler(event, lambdaContext);
};
