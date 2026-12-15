import { describe, expect, it, vi } from "vitest";
import { consoleLogger } from "./log.js";

describe("consoleLogger", () => {
  it("prefixes each line with its level token so a filter can match the level", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      consoleLogger.info("walk completed");
      consoleLogger.warn("walk deferred");
      consoleLogger.error("walk failed");

      expect(info).toHaveBeenCalledWith("INFO walk completed");
      expect(warn).toHaveBeenCalledWith("WARN walk deferred");
      expect(error).toHaveBeenCalledWith("ERROR walk failed");
    } finally {
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("forwards context after the prefixed line", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      consoleLogger.error("rejected notification", { reason: "invalid-json" });

      expect(error).toHaveBeenCalledWith("ERROR rejected notification", {
        reason: "invalid-json",
      });
    } finally {
      error.mockRestore();
    }
  });
});
