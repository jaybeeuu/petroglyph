import { defineEndpoint } from "@petroglyph/contracts/hono";
import { getHealth } from "@petroglyph/contracts/operations";
import type { AppContext } from "./auth-middleware.js";

/** The `GET /health` route: liveness of the app, not of its dependencies. */
export const getHealthEndpoint = defineEndpoint(getHealth, (_input, c: AppContext) =>
  c.json({ status: "ok" }),
);
