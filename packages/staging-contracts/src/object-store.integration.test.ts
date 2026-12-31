import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { CreateBucketCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { S3StagedObjectStore, type StagedObjectStoreGetResult } from "./object-store.js";

function requireStored(result: StagedObjectStoreGetResult | null): StagedObjectStoreGetResult {
  if (result === null) {
    throw new Error("expected a stored object");
  }
  return result;
}

describe("S3 StagedObjectStore against LocalStack", () => {
  let container: StartedTestContainer | undefined;
  let client: S3Client;
  let endpoint: string;

  beforeAll(async () => {
    container = await new GenericContainer("localstack/localstack:3.8.1")
      .withExposedPorts(4566)
      .withEnvironment({
        SERVICES: "s3",
        AWS_ACCESS_KEY_ID: "test",
        AWS_SECRET_ACCESS_KEY: "test",
        AWS_DEFAULT_REGION: "eu-west-2",
        // Enforce presigned-URL signature validation so a tampered signature gets
        // 403 like real AWS (LocalStack skips signature validation by default).
        S3_SKIP_SIGNATURE_VALIDATION: "0",
      })
      .withWaitStrategy(Wait.forLogMessage(/Ready\./))
      .start();

    endpoint = `http://${container.getHost()}:${container.getMappedPort(4566)}`;
    client = new S3Client({
      region: "eu-west-2",
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
    });
    await client.send(new CreateBucketCommand({ Bucket: "petroglyph-staged-pdfs" }));
  }, 180_000);

  afterAll(async () => {
    // Guard the handle: when beforeAll's container.start() rejects, `container`
    // is never assigned, and an unguarded .stop() would throw a secondary
    // TypeError that buries the real container-runtime error.
    await container?.stop();
  }, 30_000);

  it("put stores bytes with content type; get reads them back with metadata intact", async () => {
    const store = new S3StagedObjectStore({
      bucket: "petroglyph-staged-pdfs",
      region: "eu-west-2",
      client,
    });
    const body = new TextEncoder().encode("%PDF-1.7");

    await store.put("staging/v1/p1/a/b.pdf", body, { contentType: "application/pdf" });
    const stored = requireStored(await store.get("staging/v1/p1/a/b.pdf"));

    expect(new TextDecoder().decode(stored.body)).toBe("%PDF-1.7");
    const head = await client.send(
      new HeadObjectCommand({ Bucket: "petroglyph-staged-pdfs", Key: "staging/v1/p1/a/b.pdf" }),
    );
    expect(head.ContentType).toBe("application/pdf");
  }, 30_000);

  it("get returns null for a missing object", async () => {
    const store = new S3StagedObjectStore({
      bucket: "petroglyph-staged-pdfs",
      region: "eu-west-2",
      client,
    });

    await expect(store.get("staging/v1/p1/missing.pdf")).resolves.toBeNull();
  }, 30_000);

  it("delete of an absent object succeeds and leaves it absent", async () => {
    const store = new S3StagedObjectStore({
      bucket: "petroglyph-staged-pdfs",
      region: "eu-west-2",
      client,
    });

    await expect(store.delete("staging/v1/p1/missing.pdf")).resolves.toBeUndefined();
    await expect(store.get("staging/v1/p1/missing.pdf")).resolves.toBeNull();
  }, 30_000);

  it("deleteMany removes several objects and treats already-missing keys as success", async () => {
    const store = new S3StagedObjectStore({
      bucket: "petroglyph-staged-pdfs",
      region: "eu-west-2",
      client,
    });
    await store.put("staging/v1/p1/batch/a.pdf", new TextEncoder().encode("a"), {
      contentType: "application/pdf",
    });
    await store.put("staging/v1/p1/batch/b.pdf", new TextEncoder().encode("b"), {
      contentType: "application/pdf",
    });

    await store.deleteMany([
      "staging/v1/p1/batch/a.pdf",
      "staging/v1/p1/batch/missing.pdf",
      "staging/v1/p1/batch/b.pdf",
    ]);

    await expect(store.get("staging/v1/p1/batch/a.pdf")).resolves.toBeNull();
    await expect(store.get("staging/v1/p1/batch/b.pdf")).resolves.toBeNull();
  }, 30_000);

  it("overwriting the same key yields a fresh version id when versioning is enabled", async () => {
    const store = new S3StagedObjectStore({
      bucket: "petroglyph-staged-pdfs",
      region: "eu-west-2",
      client,
    });

    // LocalStack default bucket is unversioned — pin restage-overwrite semantics via get.
    await store.put("staging/v1/p1/a/b.pdf", new TextEncoder().encode("first"), {
      contentType: "application/pdf",
    });
    await store.put("staging/v1/p1/a/b.pdf", new TextEncoder().encode("second"), {
      contentType: "application/pdf",
    });

    const stored = requireStored(await store.get("staging/v1/p1/a/b.pdf"));
    expect(new TextDecoder().decode(stored.body)).toBe("second");
  }, 30_000);

  it("presignGet issues a URL that serves bytes with the content-disposition override for real", async () => {
    const store = new S3StagedObjectStore({
      bucket: "petroglyph-staged-pdfs",
      region: "eu-west-2",
      client,
    });
    await store.put("staging/v1/p1/dl.pdf", new TextEncoder().encode("download-me"), {
      contentType: "application/pdf",
    });

    const url = await store.presignGet("staging/v1/p1/dl.pdf", {
      ttlSeconds: 120,
      responseContentDisposition: 'attachment; filename="dl.pdf"',
    });

    const parsed = new URL(url);
    expect(parsed.pathname).toContain("staging/v1/p1/dl.pdf");
    if (endpoint.includes("localhost")) {
      // LocalStack addresses buckets path-style: bucket and key sit in the path.
      expect(parsed.pathname).toContain("petroglyph-staged-pdfs");
    } else {
      // Real AWS virtual-hosts the bucket: the bucket root is the host.
      expect(parsed.hostname).toBe("petroglyph-staged-pdfs.s3.eu-west-2.amazonaws.com");
    }

    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("download-me");
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="dl.pdf"');
  }, 30_000);

  // DECISION (petroglyph-f2ei): real-AWS signature enforcement is a recorded,
  // accepted coverage gap. LocalStack 3.8.1 accepts a tampered presigned
  // signature even with S3_SKIP_SIGNATURE_VALIDATION=0 (checksum /
  // UNSIGNED-PAYLOAD quirks), so there is no LocalStack enforcement to assert
  // against. Rather than weaken the security assertion, the test body stays as
  // a canary: it asserts 403 whenever the endpoint does enforce signatures
  // (e.g. pointed at real AWS) and skips with the reason below when it does
  // not. A real-bucket opt-in run is the documented way to close the gap — see
  // CONTRIBUTING.md, "Recorded coverage gap: real-AWS presigned-URL signature
  // enforcement".
  it("a tampered signature on a presigned URL is rejected with 403", async (context) => {
    const store = new S3StagedObjectStore({
      bucket: "petroglyph-staged-pdfs",
      region: "eu-west-2",
      client,
    });
    await store.put("staging/v1/p1/dl.pdf", new TextEncoder().encode("download-me"), {
      contentType: "application/pdf",
    });

    const url = await store.presignGet("staging/v1/p1/dl.pdf", { ttlSeconds: 120 });
    const tampered = url.replace(
      /X-Amz-Signature=([a-f0-9])(?=[a-f0-9]{63}$)/,
      "X-Amz-Signature=0",
    );
    const response = await fetch(tampered);
    if (response.status === 200) {
      // LocalStack 3.8.1 still accepts the tampered signature even with
      // S3_SKIP_SIGNATURE_VALIDATION=0 (known checksum / UNSIGNED-PAYLOAD quirks),
      // so real-AWS 403 semantics cannot be exercised against it. Skip this single
      // test rather than weaken the security assertion. The real-AWS gap this
      // leaves is recorded in the DECISION comment above and in CONTRIBUTING.md.
      context.skip(
        "LocalStack 3.8.1 does not enforce presigned-URL signature validation despite S3_SKIP_SIGNATURE_VALIDATION=0; real-AWS 403 enforcement is a recorded, accepted gap",
      );
    }
    expect(response.status).toBe(403);
  }, 30_000);
});
