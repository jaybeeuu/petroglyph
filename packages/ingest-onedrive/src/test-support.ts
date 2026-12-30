import { vi } from "vitest";
import type { Logger } from "@petroglyph/core";

/** The three levels as separate spies, so a test asserts the level, not just the text. */
export function createLoggerStub(): Logger & {
  info: ReturnType<typeof vi.fn<(message: string) => void>>;
  warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  error: ReturnType<typeof vi.fn<(message: string) => void>>;
} {
  return {
    info: vi.fn<(message: string) => void>(),
    warn: vi.fn<(message: string) => void>(),
    error: vi.fn<(message: string) => void>(),
  };
}
