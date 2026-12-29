import {
  parseCloudEvent,
  type ConditionCheckDescriptor,
  type EventLogWriteResult,
  type EventLogWriter,
} from "@petroglyph/events";
import {
  LIVE_PROFILE_CONDITION,
  fileDeletedEvent,
  fileStagedEvent,
  type LiveProfileGuard,
} from "@petroglyph/staging-contracts";
import type { FileChangeEvent } from "../delta/delta-walk.js";

type StagedChange = Extract<FileChangeEvent, { kind: "file" }>;
type DeletedChange = Extract<FileChangeEvent, { kind: "deleted" }>;

/** Shared CE subject — the item the event is about. */
function subjectFor(change: { itemId: string }): string {
  return `files/${change.itemId}`;
}

/** Builds the event-log condition check from the profile guard it must still satisfy. */
function conditionCheckFor(
  guard: LiveProfileGuard | undefined,
): ConditionCheckDescriptor | undefined {
  if (guard === undefined) {
    return undefined;
  }
  return {
    tableName: guard.tableName,
    key: { userId: guard.userId, profileId: guard.profileId },
    conditionExpression: LIVE_PROFILE_CONDITION,
  };
}

export function emitFileStaged(
  eventLog: EventLogWriter,
  options: {
    change: Pick<StagedChange, "profileId" | "itemId" | "relativePath" | "eTag"> & {
      name: string;
    };
    s3Key: string;
    mimeType: string;
    emissionId: string;
    guard?: LiveProfileGuard;
  },
): Promise<EventLogWriteResult> {
  // changeType is a permanent "created" only until petroglyph-j1gn.17 derives
  // the created-vs-updated distinction from real state.
  const document = parseCloudEvent(
    {
      specversion: "1.0",
      id: options.emissionId,
      source: `onedrive://profiles/${options.change.profileId}`,
      type: "petroglyph.file.staged",
      time: new Date().toISOString(),
      datacontenttype: "application/json",
      dataschema: "https://schemas.petroglyph.dev/file-staged/v1.json",
      subject: subjectFor(options.change),
      data: {
        profileId: options.change.profileId,
        source: "onedrive",
        changeType: "created",
        itemId: options.change.itemId,
        name: options.change.name,
        relativePath: options.change.relativePath,
        s3Key: options.s3Key,
        mimeType: options.mimeType,
        // The provider's content version travels with the change so the
        // consumer can record it on the change-log row.
        ...(options.change.eTag === undefined ? {} : { eTag: options.change.eTag }),
      },
    },
    fileStagedEvent,
  );
  return eventLog.putIfAbsent(document, conditionCheckFor(options.guard));
}

export function emitFileDeleted(
  eventLog: EventLogWriter,
  options: {
    change: Pick<DeletedChange, "profileId" | "itemId"> & {
      name?: string;
      relativePath?: string;
      isFolder: boolean;
    };
    emissionId: string;
    guard?: LiveProfileGuard;
  },
): Promise<EventLogWriteResult> {
  // Only a folder whose parent path AND name both survived on the wire has a
  // path the adapter can honestly name. Everything else is carried by itemId:
  // Unit 2 resolves the object from its own record, so no key is guessed here.
  const sweepPath = options.change.isFolder ? deletedOwnPath(options.change) : undefined;
  const document = parseCloudEvent(
    {
      specversion: "1.0",
      id: options.emissionId,
      source: `onedrive://profiles/${options.change.profileId}`,
      type: "petroglyph.file.deleted",
      time: new Date().toISOString(),
      datacontenttype: "application/json",
      dataschema: "https://schemas.petroglyph.dev/file-deleted/v1.json",
      subject: subjectFor(options.change),
      data: {
        profileId: options.change.profileId,
        source: "onedrive",
        changeType: "deleted",
        itemId: options.change.itemId,
        ...(sweepPath === undefined ? {} : { relativePath: sweepPath, s3Key: null }),
      },
    },
    fileDeletedEvent,
  );
  return eventLog.putIfAbsent(document, conditionCheckFor(options.guard));
}

/**
 * The deleted thing's own normalized path — parent/name, or name at the root —
 * and ONLY when both halves are known. Graph strips the name and the parent
 * path on delete, so an absent half means the path is unknowable and no sweep
 * hint may be invented: the consumer sweeps under this path, so a wrong one
 * would delete the wrong records.
 */
export function deletedOwnPath(change: {
  name?: string;
  relativePath?: string;
}): string | undefined {
  if (change.name === undefined || change.relativePath === undefined) {
    return undefined;
  }
  return change.relativePath === "" ? change.name : `${change.relativePath}/${change.name}`;
}
