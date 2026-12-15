import { z } from "zod";

/**
 * The source item's version. Non-empty so an empty header is "unknown", never
 * "unchanged", and bounded so one oversized provider string cannot bloat the
 * change-log, record or feed payload.
 */
export const eTagSchema = z.string().min(1).max(256);
