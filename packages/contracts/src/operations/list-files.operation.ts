import { z } from "zod";
import { defineOperation } from "../operation.js";
import { flatErrorSchema, structuredErrorSchema } from "../responses/error.js";
import { feedEntryResponseSchema } from "../responses/feed.js";
import { profileIdParamsSchema } from "./params.js";

/**
 * The `/profiles/{id}/files` query. `after` names the change-log sequence (or
 * the opaque response cursor) to resume after; `limit` defaults to 25 and is
 * capped at 100. `.strict()` rejects an unknown key instead of stripping it and
 * silently restarting at page one.
 */
export const listFilesQuerySchema = z
  .object({
    after: z.string().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();

/**
 * One page of the delivered files for one profile. Served by
 * `packages/staging-delivery`, which mounts it through `defineEndpoint` so this
 * schema governs the route.
 *
 * The profile is named in the path: a deleted profile answers `410` and a
 * disabled profile answers `409`, neither the same answer as an empty page.
 * `after` names the change-log seq to resume after; the response `nextToken`
 * is the opaque cursor the caller sends back as `after`.
 */
export const listFiles = defineOperation({
  id: "listFiles",
  method: "get",
  path: "/profiles/{id}/files",
  summary: "List the delivered files for a profile",
  tags: ["files"],
  request: {
    params: profileIdParamsSchema,
    query: listFilesQuerySchema,
    rejection: { error: "Invalid files query", includeIssues: true },
  },
  responses: {
    200: z.object({ files: z.array(feedEntryResponseSchema), nextToken: z.string().nullable() }),
    400: flatErrorSchema,
    404: flatErrorSchema,
    409: structuredErrorSchema,
    410: structuredErrorSchema,
  },
});
