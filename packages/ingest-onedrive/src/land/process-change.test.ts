import { describe, expect, it, vi, type Mock } from "vitest";
import {
  parseCloudEvent,
  type CloudEvent,
  type ConditionCheckDescriptor,
  type EventLogWriteResult,
} from "@petroglyph/events";
import {
  fileDeletedEvent,
  fileStagedEvent,
  type FileDeletedData,
  type FileStagedData,
  type LiveProfileGuard,
  type StagedObjectStore,
} from "@petroglyph/staging-contracts";
import { processChange, type ProcessChangeDeps } from "./process-change.js";
import type { GraphClient } from "../tokens/graph-client.js";
import type { FileChangeEvent } from "../delta/delta-walk.js";
import { createLoggerStub } from "../test-support.js";

const PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n1 0 obj");
const HTML_BYTES = new TextEncoder().encode("<!DOCTYPE html><html><body>fake</body></html>");

const created: FileChangeEvent = {
  kind: "file",
  profileId: "p1",
  itemId: "item-1",
  name: "a.pdf",
  relativePath: "notes",
  mimeType: "application/pdf",
};

const deletedChange: FileChangeEvent = {
  kind: "deleted",
  profileId: "p1",
  itemId: "item-1",
  name: "a.pdf",
  relativePath: "notes",
  isFolder: false,
};

const folderDeleted: FileChangeEvent = {
  ...deletedChange,
  itemId: "folder-1",
  name: "sub",
  relativePath: "notes",
  isFolder: true,
};

function bytesResponse(bytes: Uint8Array, status = 200): Response {
  return new Response(bytes, { status });
}

const GUARD: LiveProfileGuard = {
  tableName: "petroglyph-sync-profiles",
  userId: "user-1",
  profileId: "p1",
};

interface Harness {
  graph: GraphClient;
  request: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn<StagedObjectStore["put"]>>;
  deleteObject: ReturnType<typeof vi.fn<StagedObjectStore["delete"]>>;
  putIfAbsent: Mock<
    (
      document: CloudEvent<unknown>,
      conditionCheck?: ConditionCheckDescriptor,
    ) => Promise<EventLogWriteResult>
  >;
  log: ReturnType<typeof createLoggerStub>;
  run: (change: FileChangeEvent, emissionId?: string) => Promise<string>;
}

function makeHarness(
  scriptedGraph: (path: string) => Response = () => bytesResponse(PDF_BYTES),
  overrides: Partial<ProcessChangeDeps> = {},
): Harness {
  const request = vi.fn<(path: string) => Promise<Response>>();
  request.mockImplementation((path: string) => Promise.resolve(scriptedGraph(path)));
  const graph: GraphClient = { request };
  const put = vi.fn<StagedObjectStore["put"]>().mockResolvedValue({});
  const deleteObject = vi.fn<StagedObjectStore["delete"]>().mockResolvedValue(undefined);
  const store: StagedObjectStore = {
    put,
    delete: deleteObject,
    deleteMany: () => Promise.resolve(),
    get: () => Promise.resolve(null),
    presignGet: () => Promise.resolve(""),
  };
  const putIfAbsent = vi
    .fn<
      (
        document: CloudEvent<unknown>,
        conditionCheck?: ConditionCheckDescriptor,
      ) => Promise<EventLogWriteResult>
    >()
    .mockResolvedValue(true);
  const eventLog = { putIfAbsent };
  const log = createLoggerStub();
  const deps: ProcessChangeDeps = {
    graph,
    store,
    eventLog,
    log,
    emissionId: "emission-default",
    ...overrides,
  };
  return {
    graph,
    request,
    put,
    deleteObject,
    putIfAbsent,
    log,
    run: (change, emissionId) =>
      processChange(change, { ...deps, emissionId: emissionId ?? "emission-default" }),
  };
}

describe("processChange", () => {
  it("fetches /content, lands the bytes with the detected content type, then emits FileStagedEvent", async () => {
    const { request, put, putIfAbsent, run } = makeHarness();

    const outcome = await run(created);

    expect(outcome).toBe("landed");
    expect(request).toHaveBeenCalledWith("/me/drive/items/item-1/content");

    expect(put).toHaveBeenCalledWith("staging/v1/p1/notes/a.pdf", PDF_BYTES, {
      contentType: "application/pdf",
    });

    expect(putIfAbsent).toHaveBeenCalledTimes(1);
    const document = parseCloudEvent<FileStagedData>(
      putIfAbsent.mock.calls[0]?.[0],
      fileStagedEvent,
    );
    expect(document.type).toBe("petroglyph.file.staged");
    expect(document.id).toBe("emission-default");
    expect(document.source).toBe("onedrive://profiles/p1");
    expect(document.data).toMatchObject({
      profileId: "p1",
      source: "onedrive",
      changeType: "created",
      itemId: "item-1",
      name: "a.pdf",
      relativePath: "notes",
      s3Key: "staging/v1/p1/notes/a.pdf",
      mimeType: "application/pdf",
    });
  });

  it("carries the driveItem version onto the staged event", async () => {
    const { putIfAbsent, run } = makeHarness();

    await run({ ...created, eTag: '"{GUID},22"' });

    const document = putIfAbsent.mock.calls[0]?.[0];
    expect(document).toMatchObject({ data: { eTag: '"{GUID},22"' } });
  });

  it("passes the live-profile condition check descriptor to the event-log write", async () => {
    const harness = makeHarness(() => bytesResponse(PDF_BYTES), {
      guard: GUARD,
      isProfileLive: () => Promise.resolve(true),
    });

    const outcome = await harness.run(created);

    expect(outcome).toBe("landed");
    expect(harness.putIfAbsent).toHaveBeenCalledWith(expect.anything(), {
      tableName: "petroglyph-sync-profiles",
      key: { userId: "user-1", profileId: "p1" },
      conditionExpression: "attribute_exists(userId) AND attribute_not_exists(deletedAt)",
    });
  });

  it("does not land an object or emit when the profile is deleted before landing", async () => {
    const harness = makeHarness(() => bytesResponse(PDF_BYTES), {
      guard: GUARD,
      isProfileLive: () => Promise.resolve(false),
    });

    const outcome = await harness.run(created);

    expect(outcome).toBe("profile-deleted");
    expect(harness.put).not.toHaveBeenCalled();
    expect(harness.putIfAbsent).not.toHaveBeenCalled();
  });

  it("deletes the just-landed object when the guarded emit condition fails", async () => {
    const harness = makeHarness(() => bytesResponse(PDF_BYTES), {
      guard: GUARD,
      isProfileLive: () => Promise.resolve(true),
    });
    harness.putIfAbsent.mockResolvedValue("condition-failed");

    const outcome = await harness.run(created);

    expect(outcome).toBe("profile-deleted");
    expect(harness.put).toHaveBeenCalledTimes(1);
    expect(harness.deleteObject).toHaveBeenCalledWith("staging/v1/p1/notes/a.pdf");
  });

  it("does not emit a deleted event when the profile is deleted", async () => {
    const harness = makeHarness(() => bytesResponse(PDF_BYTES), {
      guard: GUARD,
      isProfileLive: () => Promise.resolve(false),
    });

    const outcome = await harness.run(deletedChange);

    expect(outcome).toBe("profile-deleted");
    expect(harness.putIfAbsent).not.toHaveBeenCalled();
  });

  it("emits no version key when the change carries none", async () => {
    const { putIfAbsent, run } = makeHarness();

    await run(created);

    const document = putIfAbsent.mock.calls[0]?.[0];
    expect(document).not.toHaveProperty("data.eTag");
  });

  it("pre-filter: claim and extension both non-pdf -> no download, no land, no event", async () => {
    const harness = makeHarness();
    const nonPdf: FileChangeEvent = {
      ...created,
      kind: "file",
      name: "notes.txt",
      mimeType: "text/plain",
    };

    const outcome = await harness.run(nonPdf);

    expect(outcome).toBe("skipped");
    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.put).not.toHaveBeenCalled();
    expect(harness.putIfAbsent).not.toHaveBeenCalled();
  });

  it("file with no name is skipped before fetch and logged at ERROR (no staging key can be derived)", async () => {
    const harness = makeHarness();
    const anonymousFile: FileChangeEvent = {
      kind: "file",
      profileId: "p1",
      itemId: "item-1",
      relativePath: "notes",
      mimeType: "application/pdf",
    };

    const outcome = await harness.run(anonymousFile);

    expect(outcome).toBe("skipped");
    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.put).not.toHaveBeenCalled();
    expect(harness.putIfAbsent).not.toHaveBeenCalled();
    // The cursor advances past the item, so this is the only line for a file that
    // never landed: it has to survive an ERROR filter.
    expect(harness.log.error).toHaveBeenCalledTimes(1);
    expect(harness.log.warn).not.toHaveBeenCalled();
  });

  it("gate+land: mimeType in the event equals the detected type, never the vendor claim", async () => {
    const claimLied: FileChangeEvent = {
      ...created,
      kind: "file",
      mimeType: "application/octet-stream", // vendor claims otherwise; bytes decide
    };
    const { putIfAbsent, run } = makeHarness();

    await run(claimLied);

    const document = parseCloudEvent<FileStagedData>(
      putIfAbsent.mock.calls[0]?.[0],
      fileStagedEvent,
    );
    expect(document.data.mimeType).toBe("application/pdf");
    expect(document.data.s3Key).toBe("staging/v1/p1/notes/a.pdf");
  });

  it("lie telemetry: claim pdf but bytes are not a PDF -> no put, no event, triple at ERROR", async () => {
    const harness = makeHarness(() => bytesResponse(HTML_BYTES));

    const outcome = await harness.run(created);

    expect(outcome).toBe("gate-rejected");
    expect(harness.put).not.toHaveBeenCalled();
    expect(harness.putIfAbsent).not.toHaveBeenCalled();
    // A file the user asked for that never lands is a data-integrity fault: the
    // line has to survive an ERROR filter, so WARN is not enough.
    expect(harness.log.error).toHaveBeenCalledTimes(1);
    expect(harness.log.warn).not.toHaveBeenCalled();
    const triple = harness.log.error.mock.calls[0]?.[0] ?? "";
    expect(triple).toContain("application/pdf"); // claim
    expect(triple).toContain("a.pdf"); // extension
    expect(triple).toContain("null"); // detected
    expect(triple).toContain("p1"); // profile, so the drive is locatable
    expect(triple).toContain(`${HTML_BYTES.byteLength} bytes`); // size: truncation or a wrong claim
  });

  it("deleted: emits FileDeletedEvent carrying itemId only — no path, no staging key", async () => {
    const { put, putIfAbsent, run } = makeHarness();

    const outcome = await run(deletedChange);

    expect(outcome).toBe("deleted");
    expect(put).not.toHaveBeenCalled();
    const document = parseCloudEvent<FileDeletedData>(
      putIfAbsent.mock.calls[0]?.[0],
      fileDeletedEvent,
    );
    expect(document.type).toBe("petroglyph.file.deleted");
    // The adapter does not own the key: Unit 2 resolves it from its own record.
    expect(document.data).toEqual({
      profileId: "p1",
      source: "onedrive",
      changeType: "deleted",
      itemId: "item-1",
    });
  });

  it("a deleted folder with its parent path and name on the wire carries the sweep hint and still never deletes objects", async () => {
    const { put, putIfAbsent, run } = makeHarness();

    await run(folderDeleted);

    expect(put).not.toHaveBeenCalled();
    const document = parseCloudEvent<FileDeletedData>(
      putIfAbsent.mock.calls[0]?.[0],
      fileDeletedEvent,
    );
    expect(document.data).toMatchObject({ relativePath: "notes/sub", s3Key: null });
  });

  it("a path-less deleted folder carries no sweep hint — no path can be rebuilt from a parent id", async () => {
    const harness = makeHarness();
    const pathlessFolder: FileChangeEvent = {
      kind: "deleted",
      profileId: "p1",
      itemId: "folder-1",
      isFolder: true,
    };

    const outcome = await harness.run(pathlessFolder);

    expect(outcome).toBe("deleted");
    const document = parseCloudEvent<FileDeletedData>(
      harness.putIfAbsent.mock.calls[0]?.[0],
      fileDeletedEvent,
    );
    expect(document.data).toEqual({
      profileId: "p1",
      source: "onedrive",
      changeType: "deleted",
      itemId: "folder-1",
    });
  });

  it("a deleted folder whose name is omitted carries no sweep hint, never an itemId-derived path", async () => {
    const harness = makeHarness();
    const anonymousFolder: FileChangeEvent = {
      kind: "deleted",
      profileId: "p1",
      itemId: "folder-1",
      relativePath: "notes",
      isFolder: true,
    };

    const outcome = await harness.run(anonymousFolder);

    expect(outcome).toBe("deleted");
    const document = parseCloudEvent<FileDeletedData>(
      harness.putIfAbsent.mock.calls[0]?.[0],
      fileDeletedEvent,
    );
    expect(document.data).toEqual({
      profileId: "p1",
      source: "onedrive",
      changeType: "deleted",
      itemId: "folder-1",
    });
  });

  it("fetch 404: no land, no event, logged at ERROR (the next walk re-evaluates)", async () => {
    const harness = makeHarness(() => bytesResponse(new Uint8Array(0), 404));

    const outcome = await harness.run(created);

    expect(outcome).toBe("fetch-404");
    expect(harness.put).not.toHaveBeenCalled();
    expect(harness.putIfAbsent).not.toHaveBeenCalled();
    // The item never landed and the walk moves past it, so this stays ERROR.
    expect(harness.log.error).toHaveBeenCalledTimes(1);
    expect(harness.log.warn).not.toHaveBeenCalled();
  });

  it("fetch 5xx surfaces as a failure: no partial event, caller retries the job", async () => {
    const harness = makeHarness(() => bytesResponse(new Uint8Array(0), 503));

    await expect(harness.run(created)).rejects.toThrow(
      "Content fetch for item-1 failed with status 503",
    );
    expect(harness.put).not.toHaveBeenCalled();
    expect(harness.putIfAbsent).not.toHaveBeenCalled();
  });

  it("deletes the just-landed object when emit throws and surfaces the failure", async () => {
    const harness = makeHarness();
    harness.putIfAbsent.mockRejectedValue(new Error("event-log write failed"));

    await expect(harness.run(created)).rejects.toThrow("event-log write failed");
    expect(harness.put).toHaveBeenCalledTimes(1);
    expect(harness.putIfAbsent).toHaveBeenCalledTimes(1);
    expect(harness.deleteObject).toHaveBeenCalledWith("staging/v1/p1/notes/a.pdf");
  });

  it("surfaces the emit failure even when cleanup delete fails", async () => {
    const harness = makeHarness();
    harness.putIfAbsent.mockRejectedValue(new Error("event-log write failed"));
    harness.deleteObject.mockRejectedValue(new Error("s3 delete failed"));

    await expect(harness.run(created)).rejects.toThrow("event-log write failed");
    expect(harness.deleteObject).toHaveBeenCalledWith("staging/v1/p1/notes/a.pdf");
  });

  it("logs only the error name and profile/item identity when cleanup delete fails, never the s3Key or raw message", async () => {
    const harness = makeHarness();
    harness.putIfAbsent.mockRejectedValue(new Error("event-log write failed"));
    harness.deleteObject.mockRejectedValue(
      Object.assign(
        new Error(
          "AccessDenied deleting staging/v1/p1/notes/a.pdf at https://s3.example/?X-Amz-Signature=secret",
        ),
        { name: "AccessDenied" },
      ),
    );

    await expect(harness.run(created)).rejects.toThrow("event-log write failed");

    expect(harness.log.error).toHaveBeenCalledTimes(1);
    expect(harness.log.error).toHaveBeenCalledWith(
      "[land] failed to delete landed object for profileId=p1 itemId=item-1: AccessDenied",
    );
    const logged = harness.log.error.mock.calls.map(([entry]) => entry).join("\n");
    expect(logged).not.toContain("staging/v1/p1/notes/a.pdf");
    expect(logged).not.toContain("X-Amz-Signature");
  });

  it("idempotency by construction: the same change re-derives the same key", async () => {
    const { put, run } = makeHarness();

    await run(created);
    await run(created);

    expect(put.mock.calls.map((call) => call[0])).toEqual([
      "staging/v1/p1/notes/a.pdf",
      "staging/v1/p1/notes/a.pdf",
    ]);
  });

  it("redelivery of the same job reuses the emission id — the log dedupes source+id at write (row 7)", async () => {
    const { run, putIfAbsent } = makeHarness();

    await run(created, "emission-1");
    await run(created, "emission-1");

    expect(putIfAbsent.mock.calls.map(([document]) => document.id)).toEqual([
      "emission-1",
      "emission-1",
    ]);
    expect(putIfAbsent.mock.calls.length).toBe(2);
  });

  it("a suppressed staged write (putIfAbsent false) is deduped, not landed — the bytes were still staged", async () => {
    const harness = makeHarness();
    harness.putIfAbsent.mockResolvedValue(false);

    const outcome = await harness.run(created);

    expect(outcome).toBe("deduped");
    expect(harness.put).toHaveBeenCalledTimes(1);
    expect(harness.deleteObject).not.toHaveBeenCalled();
  });

  it("a suppressed deleted write (putIfAbsent false) is deduped, not deleted", async () => {
    const harness = makeHarness();
    harness.putIfAbsent.mockResolvedValue(false);

    const outcome = await harness.run(deletedChange);

    expect(outcome).toBe("deduped");
    expect(harness.put).not.toHaveBeenCalled();
  });
});
