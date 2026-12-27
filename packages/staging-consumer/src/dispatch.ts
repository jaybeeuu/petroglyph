import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import type { CloudEvent } from "@petroglyph/events";
import {
  fileDeletedEvent,
  fileStagedEvent,
  type FileDeletedData,
  type FileStagedData,
  type LiveProfileGuard,
  type StagedChangeLog,
  type StagedIndexStore,
  type StagedObjectStore,
} from "@petroglyph/staging-contracts";
import { applyDeleted, applyStaged } from "./index-apply.js";

export interface DispatchDependencies {
  index: StagedIndexStore;
  /** The change log every applied stage and delete appends to. */
  changeLog: StagedChangeLog;
  objectStore: StagedObjectStore;
  /**
   * The guard of a live profile, or null when the row carries `deletedAt`. A
   * staged or deleted event is skipped for a deleted profile: the delete wins
   * over a walk still in flight, and the purge must not leave a row written
   * after it finished. A missing index row throws so the message is retried
   * instead of dropped while the GSI catches up. The returned guard also
   * conditions the writes themselves, so a delete that commits mid-apply
   * rejects them.
   */
  findLiveProfile: (profileId: string) => Promise<LiveProfileGuard | null>;
  /**
   * Retention applied to newly staged rows, in seconds. Align it with the S3
   * expire-staged-pdfs lifecycle so the index row and its object age out
   * together. Omit to leave the row to the table's own policy.
   */
  ttlSeconds?: number;
  log?: (message: string) => void;
}

/** The error's name only: an S3 error message can echo the object key. */
function errorLabel(error: unknown): string {
  return error instanceof Error ? error.name : "unknown error";
}

/** Best-effort identity for a message that failed to validate — never applied. */
function extractedIdentity(document: unknown): string {
  const data = (document as { data?: unknown } | null)?.data;
  if (typeof data !== "object" || data === null) {
    return "";
  }
  const fields: string[] = [];
  const { profileId, itemId, changeType } = data as {
    profileId?: unknown;
    itemId?: unknown;
    changeType?: unknown;
  };
  if (typeof profileId === "string") fields.push(`profileId=${profileId}`);
  if (typeof itemId === "string") fields.push(`itemId=${itemId}`);
  if (typeof changeType === "string") fields.push(`changeType=${changeType}`);
  return fields.length === 0 ? "" : ` (${fields.join(" ")})`;
}

/**
 * 6.5.2.3 dispatch seam: the staging domain's internal FIFO (staged_events) →
 * the staged index + S3. Each SQS record is a CE document the forwarder wrote
 * (JSON-encoded), validated through the registered events before anything is
 * applied. A message that fails to validate or apply is reported as an SQS
 * batch item failure and never partially applied; the rest of the batch
 * continues. One poison therefore retries alone.
 */
export function createDispatchHandler(
  deps: DispatchDependencies,
): (event: SQSEvent) => Promise<SQSBatchResponse> {
  const log = deps.log ?? console.error;
  return async (event) => {
    const batchItemFailures: SQSBatchResponse["batchItemFailures"] = [];

    for (const record of event.Records) {
      let document: unknown;
      try {
        document = JSON.parse(record.body);
      } catch (error) {
        log(
          `[dispatch] malformed staged_events message messageId=${record.messageId}: ${errorLabel(error)}`,
        );
        batchItemFailures.push({ itemIdentifier: record.messageId });
        continue;
      }

      const stagedResult = fileStagedEvent.safeParse(document);
      if (stagedResult.success) {
        const staged = stagedResult.data as CloudEvent<FileStagedData>;
        try {
          const guard = await deps.findLiveProfile(staged.data.profileId);
          if (guard === null) {
            log(
              `[dispatch] skipped petroglyph.file.staged profileId=${staged.data.profileId} itemId=${staged.data.itemId}: profile is deleted`,
            );
            continue;
          }
          const outcome = await applyStaged({
            index: deps.index,
            changeLog: deps.changeLog,
            changeId: staged.id,
            data: staged.data,
            guard,
            ...(deps.ttlSeconds === undefined ? {} : { ttlSeconds: deps.ttlSeconds }),
          });
          if (outcome.status === "profile-deleted") {
            log(
              `[dispatch] skipped petroglyph.file.staged profileId=${staged.data.profileId} itemId=${staged.data.itemId}: profile is deleted`,
            );
            continue;
          }
          log(
            `[dispatch] applied petroglyph.file.staged profileId=${staged.data.profileId} itemId=${staged.data.itemId} changeType=${staged.data.changeType}`,
          );
        } catch (error) {
          log(
            `[dispatch] failed to apply messageId=${record.messageId} (petroglyph.file.staged profileId=${staged.data.profileId} itemId=${staged.data.itemId} changeType=${staged.data.changeType}): ${errorLabel(error)}`,
          );
          batchItemFailures.push({ itemIdentifier: record.messageId });
        }
        continue;
      }

      const deletedResult = fileDeletedEvent.safeParse(document);
      if (deletedResult.success) {
        const deleted = deletedResult.data as CloudEvent<FileDeletedData>;
        try {
          const guard = await deps.findLiveProfile(deleted.data.profileId);
          if (guard === null) {
            log(
              `[dispatch] skipped petroglyph.file.deleted profileId=${deleted.data.profileId} itemId=${deleted.data.itemId}: profile is deleted`,
            );
            continue;
          }
          const outcome = await applyDeleted({
            index: deps.index,
            objectStore: deps.objectStore,
            changeLog: deps.changeLog,
            changeId: deleted.id,
            data: deleted.data,
            guard,
          });
          if (outcome.status === "profile-deleted") {
            log(
              `[dispatch] skipped petroglyph.file.deleted profileId=${deleted.data.profileId} itemId=${deleted.data.itemId}: profile is deleted`,
            );
            continue;
          }
          log(
            `[dispatch] applied petroglyph.file.deleted profileId=${deleted.data.profileId} itemId=${deleted.data.itemId} changeType=${deleted.data.changeType}`,
          );
        } catch (error) {
          log(
            `[dispatch] failed to apply messageId=${record.messageId} (petroglyph.file.deleted profileId=${deleted.data.profileId} itemId=${deleted.data.itemId} changeType=${deleted.data.changeType}): ${errorLabel(error)}`,
          );
          batchItemFailures.push({ itemIdentifier: record.messageId });
        }
        continue;
      }

      log(
        `[dispatch] malformed staged_events message messageId=${record.messageId}${extractedIdentity(document)}: does not match a registered file event`,
      );
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }

    return { batchItemFailures };
  };
}
