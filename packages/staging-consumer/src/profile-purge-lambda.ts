import { SQSClient } from "@aws-sdk/client-sqs";
import type { DynamoDBBatchResponse, DynamoDBRecord, DynamoDBStreamEvent } from "aws-lambda";
import { z } from "zod";
import { errorLabel } from "./error-label.js";
import { createProfilePurgeQueue, type ProfileRef } from "./profile-purge-message.js";
import type { Queue } from "./queue.js";

/**
 * The parts of a profiles-stream image the stream handler reads. A stream
 * record is external input, so the image is checked rather than trusted.
 */
const profileImageSchema = z.looseObject({
  userId: z.object({ S: z.string().min(1) }),
  profileId: z.object({ S: z.string().min(1) }),
  deletedAt: z.object({ S: z.string().min(1) }).optional(),
});

const deletedProfileImageSchema = profileImageSchema.extend({
  deletedAt: z.object({ S: z.string().min(1) }),
});

/**
 * The profile of a deletion transition, or undefined for a record that must
 * not start a purge.
 *
 * The transition is `NewImage.deletedAt` present and `OldImage.deletedAt`
 * absent. That excludes a rename or an edit (no deletedAt at all) and a later
 * change to an already-deleted profile (both images carry it), so the purge runs
 * once per deletion, never on a response to some other write. An OldImage that
 * is missing or fails validation is not a proven deletion transition, so this
 * fails closed and returns undefined.
 */
function resolveDeletedProfile(record: DynamoDBRecord): ProfileRef | undefined {
  if (record.eventName !== "MODIFY") {
    return undefined;
  }
  const newImage = deletedProfileImageSchema.safeParse(record.dynamodb?.NewImage);
  if (!newImage.success) {
    return undefined;
  }
  const oldImage = profileImageSchema.safeParse(record.dynamodb?.OldImage);
  if (!oldImage.success || oldImage.data.deletedAt !== undefined) {
    return undefined;
  }
  return {
    userId: newImage.data.userId.S,
    profileId: newImage.data.profileId.S,
  };
}

export interface ProfilePurgeHandlerDeps {
  enqueue: (profile: ProfileRef) => Promise<void>;
  log?: (message: string) => void;
}

/**
 * The profile-purge stream lambda: each deletion transition enqueues one purge
 * message and acknowledges the stream record. Enqueue failure fails that record
 * so DynamoDB Streams retries it; a non-deletion record is skipped silently.
 * Progress never depends on stream retries — the worker owns the purge and
 * signals remaining work with a continuation message.
 */
export function createProfilePurgeHandler(
  deps: ProfilePurgeHandlerDeps,
): (event: DynamoDBStreamEvent) => Promise<DynamoDBBatchResponse> {
  const log = deps.log ?? console.error;

  return async (event) => {
    const batchItemFailures: DynamoDBBatchResponse["batchItemFailures"] = [];

    for (const record of event.Records) {
      const profile = resolveDeletedProfile(record);
      if (profile === undefined) {
        continue;
      }
      try {
        await deps.enqueue(profile);
      } catch (error) {
        const sequenceNumber = record.dynamodb?.SequenceNumber;
        log(
          `[profile-purge] failed to enqueue purge for profileId=${profile.profileId}: ${errorLabel(error)}`,
        );
        if (sequenceNumber === undefined) {
          log("[profile-purge] record has no sequence number; nothing to redeliver");
          continue;
        }
        batchItemFailures.push({ itemIdentifier: sequenceNumber });
      }
    }

    return { batchItemFailures };
  };
}

let cachedSqsClient: SQSClient | undefined;

function sqsClient(): SQSClient {
  cachedSqsClient ??= new SQSClient({});
  return cachedSqsClient;
}

function requiredQueueUrl(): string {
  const value = process.env["PROFILE_PURGE_QUEUE_URL"];
  if (value === undefined || value === "") {
    throw new Error("PROFILE_PURGE_QUEUE_URL env var not set");
  }
  return value;
}

function createPurgeQueue(): Queue<ProfileRef> {
  return createProfilePurgeQueue({ client: sqsClient(), queueUrl: requiredQueueUrl() });
}

/** Profile-purge stream lambda entrypoint: enqueues one message per deletion. */
export const handler = (event: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> => {
  const queue = createPurgeQueue();
  return createProfilePurgeHandler({ enqueue: (profile) => queue.send(profile) })(event);
};
