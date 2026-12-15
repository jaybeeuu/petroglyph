import { z } from "zod";

/** The source item's version, bounded like the staging contracts' copy. */
const eTagSchema = z.string().min(1).max(256);

const feedEntrySchema = z.object({
  itemId: z.string().min(1),
  name: z.string().min(1),
  relativePath: z.string(),
  mimeType: z.string().min(1),
  s3PresignedUrl: z.url(),
  createdAt: z.string().min(1),
  eTag: eTagSchema.optional(),
});

const feedResponseSchema = z.object({
  files: z.array(feedEntrySchema),
  nextToken: z.string().nullable(),
});

export type FeedEntry = z.infer<typeof feedEntrySchema>;

/** Validates the delivery surface's page at the JSON boundary. */
export function parseFeed(body: unknown): FeedEntry[] {
  return feedResponseSchema.parse(body).files;
}

/** PDF magic-byte check — the same first five bytes `detectType` verifies. */
export function isPdf(bytes: Uint8Array): boolean {
  return new TextDecoder().decode(bytes.subarray(0, 5)) === "%PDF-";
}
