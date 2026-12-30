import { defineOperation } from "../operation.js";
import { flatErrorSchema } from "../responses/error.js";
import { profileIdParamsSchema } from "./params.js";

/**
 * Reset one profile's server-side sync state: its adapter delta cursor and its
 * legacy file records. The profile is named in the path, so an unknown profile
 * answers `404` and a soft-deleted one answers `410`. The server resets the
 * named profile and nothing else; whether the client clears its own local
 * feed state is a client decision, so no scope is sent and no reset token is
 * returned. A disabled profile may still be reset, and the success carries no
 * body, so no success schema is declared for it.
 */
export const resetSync = defineOperation({
  id: "resetSync",
  method: "post",
  path: "/profiles/{id}/sync/reset",
  summary: "Reset the sync state of one profile",
  tags: ["profiles"],
  request: {
    params: profileIdParamsSchema,
    rejection: { error: "Invalid profile id" },
  },
  responses: {
    400: flatErrorSchema,
    404: flatErrorSchema,
    410: flatErrorSchema,
  },
});
