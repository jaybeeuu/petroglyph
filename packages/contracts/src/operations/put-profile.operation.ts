import { z } from "zod";
import { defineOperation } from "../operation.js";
import { flatErrorSchema } from "../responses/error.js";
import { syncProfileResponseSchema } from "../responses/sync-profile.js";
import { profileIdParamsSchema } from "./params.js";

/**
 * A partial profile update. Strict, so a misspelled key is rejected rather than
 * silently ignored: a rename that nobody applied is worse than a 400.
 * A supplied `sourceFolderPath` is required to name a folder below the drive
 * root; a blank or root form is rejected with 400 (see create-profile).
 */
export const putProfileBodySchema = z
  .object({
    name: z.string().min(1).optional(),
    sourceFolderPath: z.string().optional(),
    pollingIntervalMinutes: z.number().int().positive().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const putProfile = defineOperation({
  id: "putProfile",
  method: "put",
  path: "/profiles/{id}",
  summary: "Replace one sync profile",
  tags: ["profiles"],
  request: {
    params: profileIdParamsSchema,
    body: putProfileBodySchema,
    rejection: { error: "Invalid request body", includeIssues: true },
  },
  responses: {
    200: syncProfileResponseSchema,
    400: flatErrorSchema,
    404: flatErrorSchema,
    410: flatErrorSchema,
  },
});
