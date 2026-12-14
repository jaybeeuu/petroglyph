import { z } from "zod";
import { defineOperation } from "../operation.js";
import { flatErrorSchema } from "../responses/error.js";

/**
 * `username` is optional because the handler copies it from the JWT, and an
 * identity token that carries none yields `undefined` rather than a 500.
 *
 * `410` is the profile's state, not a failure of the request: once `deletedAt`
 * is set every profile-scoped route answers it, so status carries the legacy
 * flat deleted-profile body instead of a status body.
 */
const statusResponseSchema = z.object({
  github: z.object({ connected: z.boolean(), username: z.string().optional() }),
  oneDrive: z.object({ connected: z.boolean() }),
  oneDriveStatus: z.enum(["connected", "disconnected", "never_connected", "reconnect_required"]),
});

export const getStatus = defineOperation({
  id: "getStatus",
  method: "get",
  path: "/status",
  summary: "Report the user's sync status",
  tags: ["status"],
  responses: { 200: statusResponseSchema, 410: flatErrorSchema },
});
