import { beforeEach, describe, expect, it, vi } from "vitest";
import type { App, PluginManifest } from "obsidian";
import type { PetroglyphPlugin } from "./main.js";

// Use the same Notice mock and obsidian vi.mock as main.test.ts for consistency
const Notice = vi.fn();
/* eslint-disable @typescript-eslint/no-extraneous-class, @typescript-eslint/no-useless-constructor, @typescript-eslint/no-unused-vars, @typescript-eslint/explicit-function-return-type */
vi.mock("obsidian", () => ({
  Notice: Notice,
  Plugin: class {
    constructor(_app: unknown, _manifest: unknown) {}
  },
  PluginSettingTab: class {},
  App: class {},
  Modal: class {
    contentEl = { empty: vi.fn(), createEl: vi.fn(() => ({})) };
    open() {}
    close() {}
  },
  Setting: class {},
  normalizePath: (path: string) => path,
}));
/* eslint-enable @typescript-eslint/no-extraneous-class, @typescript-eslint/no-useless-constructor, @typescript-eslint/no-unused-vars, @typescript-eslint/explicit-function-return-type */

async function makePluginWithMocks(initialData?: {
  [key: string]: unknown;
}): Promise<PetroglyphPlugin> {
  const { PetroglyphPlugin } = await import("./main.js");
  const plugin = new PetroglyphPlugin({} as App, {} as PluginManifest);
  plugin.loadData = vi.fn(() => Promise.resolve(initialData ?? null));
  plugin.saveData = vi.fn();
  plugin.savePluginData = vi.fn();
  plugin.app = {} as App;
  await plugin.loadPluginData();
  return plugin;
}

describe("PetroglyphPlugin manual sync/reset commands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resetPluginState clears local token and shows notice", async () => {
    const plugin = await makePluginWithMocks({
      activeProfileId: "profile-1",
      feedCursors: { "profile-1": "tok" },
    });
    await plugin.resetPluginState();
    expect(plugin["_data"].feedCursors?.["profile-1"]).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.savePluginData).toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledWith("Plugin state reset: local sync token cleared");
  });

  it("resetPluginState asks for a profile when none is selected", async () => {
    const plugin = await makePluginWithMocks({ feedCursors: { "profile-1": "tok" } });

    await plugin.resetPluginState();

    expect(plugin["_data"].feedCursors?.["profile-1"]).toBe("tok");
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.savePluginData).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledWith("No profile selected. Cannot reset plugin state.");
  });

  it("resetServerState posts to the selected profile's sync reset route with no body", async () => {
    const plugin = await makePluginWithMocks({
      jwt: "jwt-token",
      activeProfileId: "profile-7",
    });
    global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

    await plugin.resetServerState();

    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.petroglyph.page/profiles/profile-7/sync/reset",
      {
        method: "POST",
        headers: { Authorization: "Bearer jwt-token" },
      },
    );
    expect(Notice).toHaveBeenCalledWith("Server state reset");
  });

  it("resetServerState asks for a profile when none is selected", async () => {
    const plugin = await makePluginWithMocks({ jwt: "jwt-token" });
    global.fetch = vi.fn();

    await plugin.resetServerState();

    expect(global.fetch).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledWith("No profile selected. Cannot reset server state.");
  });

  it("fullReset resets the selected profile's server state and clears only that profile's local state", async () => {
    const plugin = await makePluginWithMocks({
      jwt: "jwt-token",
      activeProfileId: "p2",
      feedCursors: { p1: "cursor-1", p2: "cursor-2" },
      feedEtags: {
        p1: { "item-1": { eTag: '"{00000000-0000-0000-0000-000000000001},1"', path: "one.pdf" } },
        p2: { "item-2": { eTag: '"{00000000-0000-0000-0000-000000000001},2"', path: "two.pdf" } },
      },
    });
    global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

    await plugin.fullReset();

    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.petroglyph.page/profiles/p2/sync/reset",
      {
        method: "POST",
        headers: { Authorization: "Bearer jwt-token" },
      },
    );
    expect(plugin["_data"].feedCursors).toEqual({ p1: "cursor-1" });
    expect(plugin["_data"].feedEtags?.["p2"]).toBeUndefined();
    expect(plugin["_data"].feedEtags?.["p1"]).toEqual({
      "item-1": { eTag: '"{00000000-0000-0000-0000-000000000001},1"', path: "one.pdf" },
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.savePluginData).toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledWith("Full reset complete");
  });

  it("fullReset asks for a profile when none is selected", async () => {
    const plugin = await makePluginWithMocks({ jwt: "jwt-token" });
    global.fetch = vi.fn();

    await plugin.fullReset();

    expect(global.fetch).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledWith("No profile selected. Cannot perform full reset.");
  });

  it("fullReset keeps local state when the server reset fails", async () => {
    const plugin = await makePluginWithMocks({
      jwt: "jwt-token",
      activeProfileId: "p2",
      feedCursors: { p2: "cursor-2" },
      feedEtags: {
        p2: { "item-2": { eTag: '"{00000000-0000-0000-0000-000000000001},2"', path: "two.pdf" } },
      },
    });
    global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 410 }));

    await plugin.fullReset();

    expect(plugin["_data"].feedCursors).toEqual({ p2: "cursor-2" });
    expect(plugin["_data"].feedEtags?.["p2"]).toEqual({
      "item-2": { eTag: '"{00000000-0000-0000-0000-000000000001},2"', path: "two.pdf" },
    });
    expect(Notice).toHaveBeenCalledWith("Full reset failed");
  });
});
