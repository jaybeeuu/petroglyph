import { describe, expect, it } from "vitest";
import { defaultProfileIdForUser } from "./default-profile.js";

describe("defaultProfileIdForUser", () => {
  it("gives two users different default profile ids", () => {
    expect(defaultProfileIdForUser("user-a")).toBe("default:user-a");
    expect(defaultProfileIdForUser("user-b")).toBe("default:user-b");
    expect(defaultProfileIdForUser("user-a")).not.toBe(defaultProfileIdForUser("user-b"));
  });
});
