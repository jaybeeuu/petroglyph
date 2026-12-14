import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./index.js";

describe("createApp env wiring", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("fails fast when STAGED_PDFS_BUCKET is not set", () => {
    vi.stubEnv("STAGED_CHANGES_TABLE", "petroglyph-staged-changes");
    vi.stubEnv("STAGED_PDFS_BUCKET", "");

    expect(() => createApp()).toThrow("STAGED_PDFS_BUCKET");
  });

  it("fails fast when STAGED_CHANGES_TABLE is not set", () => {
    vi.stubEnv("STAGED_CHANGES_TABLE", "");
    vi.stubEnv("STAGED_PDFS_BUCKET", "petroglyph-staged-pdfs");

    expect(() => createApp()).toThrow("STAGED_CHANGES_TABLE");
  });
});
