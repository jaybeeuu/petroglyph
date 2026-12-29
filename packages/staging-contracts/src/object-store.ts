import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type ServiceOutputTypes,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

/** S3 DeleteObjects accepts at most 1000 keys in one request. */
export const S3_DELETE_BATCH_LIMIT = 1000;

export interface StagedObjectStorePutResult {
  versionId?: string;
}

export interface StagedObjectStoreGetResult {
  body: Uint8Array;
  etag?: string;
}

export interface StagedObjectStorePresignGetOptions {
  ttlSeconds?: number;
  responseContentDisposition?: string;
}

/**
 * Keys and bytes, no domain knowledge. The staging domain's layout lives beside
 * this port in deriveStagingKey; presigned URLs are an S3 concern and are
 * issued from stored keys here — readers never derive keys.
 */
export interface StagedObjectStore {
  put(
    key: string,
    body: Uint8Array,
    options: { contentType?: string },
  ): Promise<StagedObjectStorePutResult>;
  /** null signals absent — callers must never receive a throw for a missing object. */
  get(key: string): Promise<StagedObjectStoreGetResult | null>;
  /** Idempotent: deleting a missing object is a no-op. */
  delete(key: string): Promise<void>;
  /**
   * Idempotent batch delete: deletes missing objects as success and chunked
   * calls at most 1000 keys per S3 request. Throws when any key in a chunk
   * reports an error so the caller does not delete its row.
   */
  deleteMany(keys: readonly string[]): Promise<void>;
  presignGet(key: string, options?: StagedObjectStorePresignGetOptions): Promise<string>;
}

function isNotFoundError(error: unknown): boolean {
  const name = (error as { name?: unknown }).name;
  return (
    name === "NotFound" ||
    (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode === 404
  );
}

/**
 * The class names the transport (S3); the `StagedObjectStore` interface stays
 * the consumer-facing capability. The interface is unchanged so consumers keep
 * injecting it and tests keep substituting fakes.
 */
export class S3StagedObjectStore implements StagedObjectStore {
  readonly #client: S3Client;
  readonly #bucket: string;

  constructor(options: { bucket: string; region: string; client?: S3Client }) {
    this.#client = options.client ?? new S3Client({ region: options.region });
    this.#bucket = options.bucket;
  }

  async put(
    key: string,
    body: Uint8Array,
    options: { contentType?: string },
  ): Promise<StagedObjectStorePutResult> {
    const output = (await this.#client.send(
      new PutObjectCommand({
        Bucket: this.#bucket,
        Key: key,
        Body: body,
        ...(options.contentType === undefined ? {} : { ContentType: options.contentType }),
      }),
    )) as ServiceOutputTypes;
    const versionId = (output as { VersionId?: string }).VersionId;
    return versionId === undefined ? {} : { versionId };
  }

  async get(key: string): Promise<StagedObjectStoreGetResult | null> {
    try {
      const output = await this.#client.send(
        new GetObjectCommand({
          Bucket: this.#bucket,
          Key: key,
        }),
      );
      const streamedBody = output.Body;
      if (streamedBody === undefined) {
        throw new Error(`Object ${key} returned no body`);
      }
      return {
        body: new Uint8Array(await streamedBody.transformToByteArray()),
        ...(output.ETag === undefined ? {} : { etag: output.ETag }),
      };
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.#client.send(
      new DeleteObjectCommand({
        Bucket: this.#bucket,
        Key: key,
      }),
    );
  }

  async deleteMany(keys: readonly string[]): Promise<void> {
    const uniqueKeys = [...new Set(keys)];
    for (let start = 0; start < uniqueKeys.length; start += S3_DELETE_BATCH_LIMIT) {
      const batch = uniqueKeys.slice(start, start + S3_DELETE_BATCH_LIMIT);
      const output = await this.#client.send(
        new DeleteObjectsCommand({
          Bucket: this.#bucket,
          Delete: {
            Objects: batch.map((key) => ({ Key: key })),
            Quiet: true,
          },
        }),
      );
      const errors = output.Errors ?? [];
      if (errors.length > 0) {
        const codes = [...new Set(errors.map((error) => error.Code ?? "unknown"))].join(", ");
        throw new Error(`S3 DeleteObjects failed for ${String(errors.length)} key(s): ${codes}`);
      }
    }
  }

  async presignGet(
    key: string,
    presignOptions?: StagedObjectStorePresignGetOptions,
  ): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.#bucket,
      Key: key,
      ...(presignOptions?.responseContentDisposition === undefined
        ? {}
        : { ResponseContentDisposition: presignOptions.responseContentDisposition }),
    });
    return getSignedUrl(this.#client, command, {
      expiresIn: presignOptions?.ttlSeconds ?? 3600,
    });
  }
}
