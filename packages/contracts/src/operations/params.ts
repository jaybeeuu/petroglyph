import { z } from "zod";

/** Path parameter of every `/profiles/{id}` operation. */
export const profileIdParamsSchema = z.object({ id: z.string().min(1) });
