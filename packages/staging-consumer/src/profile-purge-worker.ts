import type { ProfilePurgeCompletion } from "@petroglyph/core";
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import { errorLabel } from "./error-label.js";
import { profilePurgeMessageSchema, type ProfileRef } from "./profile-purge-message.js";
import type { PurgeOutcome } from "./profile-purge.js";

export interface ProfilePurgeWorkerDeps {
  purge: (profile: ProfileRef) => Promise<PurgeOutcome>;
  sendContinuation: (profile: ProfileRef) => Promise<void>;
  markPurged: (profile: ProfileRef) => Promise<ProfilePurgeCompletion>;
  log?: (message: string) => void;
}

function parseMessage(body: string): ProfileRef | undefined {
  let document: unknown;
  try {
    document = JSON.parse(body);
  } catch {
    return undefined;
  }
  const parsed = profilePurgeMessageSchema.safeParse(document);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The profile-purge worker: consumes one purge message per profile, runs one
 * bounded purge pass, and either enqueues a continuation when work remains or
 * writes `purgedAt` and returns success. A malformed message, a failed pass, a
 * failed continuation send, or an abnormal `markProfilePurged` outcome (missing
 * row or live row) reports that message as a batch item failure so SQS retries
 * it and moves it to the DLQ after `maxReceiveCount = 3`.
 *
 * Duplicate delivery and duplicate continuation are harmless: the purge
 * re-reads what remains, and marking an already-purged profile returns
 * `already-purged` as success.
 */
export function createProfilePurgeWorkerHandler(
  deps: ProfilePurgeWorkerDeps,
): (event: SQSEvent) => Promise<SQSBatchResponse> {
  const log = deps.log ?? console.error;

  return async (event) => {
    const batchItemFailures: SQSBatchResponse["batchItemFailures"] = [];

    for (const record of event.Records) {
      const profile = parseMessage(record.body);
      if (profile === undefined) {
        log(`[profile-purge] malformed purge message messageId=${record.messageId}`);
        batchItemFailures.push({ itemIdentifier: record.messageId });
        continue;
      }

      try {
        const outcome = await deps.purge(profile);
        if (outcome.status === "exhausted") {
          await deps.sendContinuation(profile);
          log(`[profile-purge] enqueued continuation for profileId=${profile.profileId}`);
          continue;
        }

        const completion = await deps.markPurged(profile);
        switch (completion) {
          case "purged":
          case "already-purged":
            log(`[profile-purge] markProfilePurged=${completion} profileId=${profile.profileId}`);
            break;
          case "missing":
          case "not-deleted":
            log(
              `[profile-purge] markProfilePurged=${completion} profileId=${profile.profileId}; reporting failure`,
            );
            batchItemFailures.push({ itemIdentifier: record.messageId });
            break;
        }
      } catch (error) {
        log(
          `[profile-purge] failed to process purge messageId=${record.messageId} profileId=${profile.profileId}: ${errorLabel(error)}`,
        );
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures };
  };
}
