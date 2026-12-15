import { describe, expect, it } from "vitest";
import { isValidSourceFolderPath, normalizeSourceFolderPath } from "./source-folder-path.js";

describe("normalizeSourceFolderPath", () => {
  it("strips a leading slash so a stored path matches delta relative paths", () => {
    expect(normalizeSourceFolderPath("/onyx/NoteAir5C/Notebooks")).toBe("onyx/NoteAir5C/Notebooks");
  });

  it("strips a trailing slash", () => {
    expect(normalizeSourceFolderPath("onyx/NoteAir5C/Notebooks/")).toBe("onyx/NoteAir5C/Notebooks");
  });

  it("collapses repeated slashes", () => {
    expect(normalizeSourceFolderPath("//onyx//NoteAir5C///Notebooks")).toBe(
      "onyx/NoteAir5C/Notebooks",
    );
  });

  it("keeps the whole drive as '/'", () => {
    expect(normalizeSourceFolderPath("/")).toBe("/");
  });

  it("leaves an already normalized path unchanged", () => {
    expect(normalizeSourceFolderPath("onyx/NoteAir5C/Notebooks")).toBe("onyx/NoteAir5C/Notebooks");
  });
});

describe("isValidSourceFolderPath", () => {
  it.each(["", "   ", "/", "///", ".", "./"])("rejects the blank or root form %j", (path) => {
    expect(isValidSourceFolderPath(path)).toBe(false);
  });

  it("accepts a folder below the drive root", () => {
    expect(isValidSourceFolderPath("onyx/NoteAir5C/Notebooks")).toBe(true);
  });
});
