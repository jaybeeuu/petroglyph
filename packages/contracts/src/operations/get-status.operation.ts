import { z } from "zod";
import { defineOperation } from "../operation.js";
import { flatErrorSchema } from "../responses/error.js";

/**
 * `username` is optional because the handler copies it from the JWT, and an
 * identity token that carries none yields `undefined` rather than a 500.
 *
 * `oneDriveStatus` reports the connection, and the connection is the token
 * vault row's `reconnectRequired` plus the user record's `oneDriveStatus`.
 * Whether the user has a profile is read from the caller's profile list only
 * when the connection is live; a disconnected caller reads no profile row and
 * no profile attribute decides the connection state.
 *
 * - `connected`: a live connection with a profile.
 * - `connected_no_profile`: a live connection with no profile yet. The user
 *   authorised OneDrive but has not chosen a folder-to-vault mapping, which is
 *   their own action. A client prompts for a profile instead of syncing.
 * - `never_connected`: no live connection on the vault row or the user record.
 * - `reconnect_required`: the stored grant or the user record says the
 *   connection died.
 *
 * `410` is the profile's state, not a failure of the request: once `deletedAt`
 * is set every profile-scoped route answers it, so status carries the legacy
 * flat deleted-profile body instead of a status body.
 */
export const oneDriveStatusSchema = z.enum([
  "connected",
  "connected_no_profile",
  "never_connected",
  "reconnect_required",
]);

export type OneDriveStatus = z.infer<typeof oneDriveStatusSchema>;

const statusResponseSchema = z.object({
  github: z.object({ connected: z.boolean(), username: z.string().optional() }),
  oneDrive: z.object({ connected: z.boolean() }),
  oneDriveStatus: oneDriveStatusSchema,
});

export const getStatus = defineOperation({
  id: "getStatus",
  method: "get",
  path: "/status",
  summary: "Report the user's sync status",
  tags: ["status"],
  responses: { 200: statusResponseSchema, 410: flatErrorSchema },
});
