import { z } from "zod";
import { defineOperation } from "../operation.js";
import { flatErrorSchema } from "../responses/error.js";
import { syncProfileResponseSchema } from "../responses/sync-profile.js";

/**
 * The body of a new profile. `sourceFolderPath` is required: a blank,
 * whitespace-only or root path (`"/"`, `"."`, `"./"`) is rejected with 400 so
 * the profile never walks the whole drive. The handler normalises a valid path
 * with the domain helper.
 * Where the files land is the plugin's own state, so no destination is sent.
 */
export const createProfileBodySchema = z.object({
  name: z.string().min(1),
  sourceFolderPath: z.string(),
  pollingIntervalMinutes: z.number().int().positive().optional(),
  enabled: z.boolean().optional(),
});

export const createProfile = defineOperation({
  id: "createProfile",
  method: "post",
  path: "/profiles",
  summary: "Create a sync profile",
  tags: ["profiles"],
  request: {
    body: createProfileBodySchema,
    rejection: { error: "Invalid profile data", includeIssues: true },
  },
  responses: { 201: syncProfileResponseSchema, 400: flatErrorSchema },
});
