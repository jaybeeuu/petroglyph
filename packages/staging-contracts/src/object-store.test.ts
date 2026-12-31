import { describe, expect, it, vi } from "vitest";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { S3StagedObjectStore, type StagedObjectStoreGetResult } from "./object-store.js";

interface PresignCommand {
  input: { [key: string]: unknown };
}

interface PresignOptions {
  expiresIn: number;
}

const getSignedUrl =
  vi.fn<(client: unknown, command: PresignCommand, options: PresignOptions) => Promise<string>>();
vi.mock("@aws-sdk/s3-request-presigner", () => ({
  getSignedUrl: (client: unknown, command: PresignCommand, options: PresignOptions) =>
    getSignedUrl(client, command, options),
}));

/** Narrow a store get result — get returns null for absent; callers expect present. */
function requireStored(result: StagedObjectStoreGetResult | null): StagedObjectStoreGetResult {
  if (result === null) {
    throw new Error("expected a stored object");
  }
  return result;
}

/**
 * The store over a transport stub. Assigning the mock send to a real client
 * keeps the client type without an unsafe cast, and the client is built
 * without I/O.
 */
function createStore(): {
  store: S3StagedObjectStore;
  client: S3Client;
  send: ReturnType<typeof vi.fn>;
} {
  const send = vi.fn();
  const client = new S3Client({ region: "eu-west-2" });
  client.send = send;
  return {
    store: new S3StagedObjectStore({
      bucket: "petroglyph-staged-pdfs",
      region: "eu-west-2",
      client,
    }),
    client,
    send,
  };
}

function sentCommand(send: ReturnType<typeof vi.fn>, index = 0): unknown {
  const call = send.mock.calls[index];
  if (call === undefined) {
    throw new Error(`expected command ${String(index)}`);
  }
  return call[0];
}

describe("S3StagedObjectStore", () => {
  it("put stores bytes with the given key and content type, returning the version id", async () => {
    const { store, send } = createStore();
    send.mockResolvedValue({ VersionId: "v-1" });

    const result = await store.put("staging/v1/p1/a.pdf", new TextEncoder().encode("pdf-bytes"), {
      contentType: "application/pdf",
    });

    expect(result).toEqual({ versionId: "v-1" });
    expect(send).toHaveBeenCalledTimes(1);
    const command = sentCommand(send);
    if (!(command instanceof PutObjectCommand)) {
      throw new Error("expected a PutObjectCommand");
    }
    expect(command.input).toMatchObject({
      Bucket: "petroglyph-staged-pdfs",
      Key: "staging/v1/p1/a.pdf",
      ContentType: "application/pdf",
    });
    expect(command.input.Body).toEqual(new TextEncoder().encode("pdf-bytes"));
  });

  it("put reports no version id when the bucket is unversioned", async () => {
    const { store, send } = createStore();
    send.mockResolvedValue({});

    const result = await store.put("staging/v1/p1/a.pdf", new TextEncoder().encode("pdf-bytes"), {
      contentType: "application/pdf",
    });

    expect(result).toEqual({});
  });

  it("get returns stored bytes and etag", async () => {
    const body = {
      transformToByteArray: vi.fn().mockResolvedValue(new TextEncoder().encode("pdf-bytes")),
    };
    const { store, send } = createStore();
    send.mockResolvedValue({ Body: body, ETag: '"abc123"' });

    const result = requireStored(await store.get("staging/v1/p1/a.pdf"));

    expect(result).toEqual({ body: new TextEncoder().encode("pdf-bytes"), etag: '"abc123"' });
    const command = sentCommand(send);
    if (!(command instanceof GetObjectCommand)) {
      throw new Error("expected a GetObjectCommand");
    }
    expect(command.input).toMatchObject({
      Bucket: "petroglyph-staged-pdfs",
      Key: "staging/v1/p1/a.pdf",
    });
  });

  it("get returns null for a missing object and never throws", async () => {
    const notFound = Object.assign(new Error("Not Found"), { name: "NotFound" });
    const { store, send } = createStore();
    send.mockRejectedValue(notFound);

    await expect(store.get("staging/v1/p1/missing.pdf")).resolves.toBeNull();
  });

  it("get rethrows errors that are not a missing object", async () => {
    const { store, send } = createStore();
    send.mockRejectedValue(new Error("boom"));

    await expect(store.get("staging/v1/p1/a.pdf")).rejects.toThrow("boom");
  });

  it("delete issues a delete request and is idempotent for missing objects", async () => {
    const { store, send } = createStore();
    send.mockResolvedValue({});

    await store.delete("staging/v1/p1/a.pdf");
    await store.delete("staging/v1/p1/a.pdf");

    expect(send).toHaveBeenCalledTimes(2);
    const command = sentCommand(send);
    if (!(command instanceof DeleteObjectCommand)) {
      throw new Error("expected a DeleteObjectCommand");
    }
    expect(command.input).toMatchObject({
      Bucket: "petroglyph-staged-pdfs",
      Key: "staging/v1/p1/a.pdf",
    });
  });

  it("deleteMany issues one batched DeleteObjects call with quiet mode", async () => {
    const { store, send } = createStore();
    send.mockResolvedValue({ Errors: [] });

    await store.deleteMany(["staging/v1/p1/a.pdf", "staging/v1/p1/b.pdf"]);

    expect(send).toHaveBeenCalledTimes(1);
    const command = sentCommand(send);
    if (!(command instanceof DeleteObjectsCommand)) {
      throw new Error("expected a DeleteObjectsCommand");
    }
    expect(command.input).toEqual({
      Bucket: "petroglyph-staged-pdfs",
      Delete: {
        Objects: [{ Key: "staging/v1/p1/a.pdf" }, { Key: "staging/v1/p1/b.pdf" }],
        Quiet: true,
      },
    });
  });

  it("deleteMany chunks at most 1000 keys into each DeleteObjects request", async () => {
    const { store, send } = createStore();
    send.mockResolvedValue({ Errors: [] });
    const keys = Array.from({ length: 1001 }, (_, index) => `staging/v1/p1/${String(index)}.pdf`);

    await store.deleteMany(keys);

    expect(send).toHaveBeenCalledTimes(2);
    const first = sentCommand(send, 0);
    const second = sentCommand(send, 1);
    if (!(first instanceof DeleteObjectsCommand) || !(second instanceof DeleteObjectsCommand)) {
      throw new Error("expected DeleteObjectsCommand calls");
    }
    expect(first.input.Delete?.Objects).toHaveLength(1000);
    expect(second.input.Delete?.Objects).toHaveLength(1);
  });

  it("deleteMany rejects when DeleteObjects reports a per-key error", async () => {
    const { store, send } = createStore();
    send.mockResolvedValue({
      Errors: [{ Key: "staging/v1/p1/b.pdf", Code: "AccessDenied" }],
    });

    await expect(store.deleteMany(["staging/v1/p1/a.pdf", "staging/v1/p1/b.pdf"])).rejects.toThrow(
      /DeleteObjects failed.*AccessDenied/,
    );
  });

  it("presignGet returns a bucket-rooted presigned URL with an expiry and content-disposition override", async () => {
    const { store, client } = createStore();

    getSignedUrl.mockResolvedValue(
      "https://petroglyph-staged-pdfs.s3.eu-west-2.amazonaws.com/staging/v1/p1/a.pdf?X-Amz-Signature=abc",
    );

    const url = await store.presignGet("staging/v1/p1/a.pdf", {
      ttlSeconds: 120,
      responseContentDisposition: 'attachment; filename="a.pdf"',
    });

    expect(url).toBe(
      "https://petroglyph-staged-pdfs.s3.eu-west-2.amazonaws.com/staging/v1/p1/a.pdf?X-Amz-Signature=abc",
    );
    expect(getSignedUrl).toHaveBeenCalledTimes(1);
    const call = getSignedUrl.mock.calls[0];
    if (call === undefined) {
      throw new Error("expected a presign call");
    }
    const [presignClient, command, options] = call;
    expect(presignClient).toBe(client);
    expect(command.input).toMatchObject({
      Bucket: "petroglyph-staged-pdfs",
      Key: "staging/v1/p1/a.pdf",
      ResponseContentDisposition: 'attachment; filename="a.pdf"',
    });
    expect(options.expiresIn).toBe(120);
  });

  it("presignGet defaults the expiry to an hour when not specified", async () => {
    const { store } = createStore();

    getSignedUrl.mockResolvedValue("https://presigned.example/url");
    await store.presignGet("staging/v1/p1/a.pdf");

    const call = getSignedUrl.mock.calls.at(-1);
    if (call === undefined) {
      throw new Error("expected a presign call");
    }
    expect(call[2].expiresIn).toBe(3600);
  });
});
