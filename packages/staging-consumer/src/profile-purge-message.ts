import type { SQSClient } from "@aws-sdk/client-sqs";
import { z } from "zod";
import { createSqsQueue, type Queue } from "./queue.js";

/** The purge handoff message: one deleted profile the worker must clean up. */
export const profilePurgeMessageSchema = z.object({
  userId: z.string().min(1),
  profileId: z.string().min(1),
});

export type ProfileRef = z.infer<typeof profilePurgeMessageSchema>;

/** Builds the typed queue binding used by the stream handler and worker. */
export function createProfilePurgeQueue(options: {
  client: SQSClient;
  queueUrl: string;
}): Queue<ProfileRef> {
  return createSqsQueue<ProfileRef>({
    client: options.client,
    queueUrl: options.queueUrl,
    encode: (profile) => JSON.stringify({ userId: profile.userId, profileId: profile.profileId }),
  });
}
