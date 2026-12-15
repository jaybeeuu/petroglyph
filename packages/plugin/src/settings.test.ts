import { beforeEach, describe, expect, it, vi } from "vitest";
import type { App, PluginManifest } from "obsidian";
import type { PetroglyphPlugin } from "./main.js";

const buttonHandlers = new Map<string, () => Promise<void> | void>();
const textHandlers = new Map<string, (value: string) => Promise<void> | void>();
let currentSettingName = "";

/* eslint-disable @typescript-eslint/no-extraneous-class, @typescript-eslint/no-useless-constructor, @typescript-eslint/no-unused-vars, @typescript-eslint/explicit-function-return-type */
vi.mock("obsidian", () => ({
  Notice: Notice,

  Plugin: class {
    constructor(_app: unknown, _manifest: unknown) {}
  },
  PluginSettingTab: class {
    containerEl = {
      empty: vi.fn(),
      createEl: vi.fn(),
    };
  },
  App: class {},
  Modal: class {
    contentEl = { empty: vi.fn(), createEl: vi.fn(() => ({})) };
    onOpen() {}
    open() {
      this.onOpen();
    }
    close() {}
  },
  Setting: class {
    setName(name: string) {
      currentSettingName = name;
      return this;
    }
    setHeading() {
      return this;
    }
    setDesc(_: string) {
      return this;
    }
    addButton(fn: (btn: ButtonStub) => void) {
      let buttonText = "";
      const btn: ButtonStub = {
        setButtonText(text: string) {
          buttonText = text;
          return btn;
        },
        setCta() {
          return btn;
        },
        setWarning() {
          return btn;
        },
        onClick(cb: () => void) {
          buttonHandlers.set(buttonText, cb);
          return btn;
        },
      };
      fn(btn);
      return this;
    }
    addText(fn: (text: TextStub) => void) {
      const text: TextStub = {
        setPlaceholder(_: string) {
          return text;
        },
        setValue(_: string) {
          return text;
        },
        onChange(cb: (v: string) => Promise<void> | void) {
          textHandlers.set(currentSettingName, cb);
          return text;
        },
      };
      fn(text);
      return this;
    }
  },
}));
/* eslint-enable @typescript-eslint/no-extraneous-class, @typescript-eslint/no-useless-constructor, @typescript-eslint/no-unused-vars, @typescript-eslint/explicit-function-return-type */

interface ButtonStub {
  setButtonText(text: string): ButtonStub;
  setCta(): ButtonStub;
  setWarning(): ButtonStub;
  onClick(cb: () => void): ButtonStub;
}

interface TextStub {
  setPlaceholder(ph: string): TextStub;
  setValue(val: string): TextStub;
  onChange(cb: (v: string) => Promise<void> | void): TextStub;
}

const Notice = vi.fn();

async function makePlugin(
  options: { username?: string; oneDriveConnected?: boolean } = {},
): Promise<PetroglyphPlugin> {
  const { PetroglyphPlugin: PluginClass } = await import("./main.js");

  const plugin = new PluginClass({} as App, {} as PluginManifest);
  plugin.loadData = vi.fn(() => Promise.resolve(null));
  plugin.saveData = vi.fn();
  plugin.registerObsidianProtocolHandler = vi.fn();
  plugin.addSettingTab = vi.fn();
  plugin.app = {} as App;

  await plugin.loadPluginData();

  if (options.username !== undefined) {
    plugin.setCredentials("jwt-token", "refresh-token", options.username);
  }

  if (options.oneDriveConnected !== undefined) {
    plugin.setOneDriveConnected(options.oneDriveConnected);
  }

  return plugin;
}

describe("PetroglyphSettingTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    buttonHandlers.clear();
    textHandlers.clear();
    currentSettingName = "";
  });

  it("renders once per state change, however many times it has rendered", async () => {
    const plugin = await makePlugin();
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();
    tab.display();
    const displaySpy = vi.spyOn(tab, "display");

    plugin.refreshSettingsUi();

    expect(displaySpy).toHaveBeenCalledTimes(1);
  });

  it("shows Connect button when logged out", async () => {
    const plugin = await makePlugin();
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();
    expect(buttonHandlers.has("Connect")).toBe(true);
    expect(buttonHandlers.has("Disconnect")).toBe(false);
  });

  it("shows Disconnect button when logged in", async () => {
    const plugin = await makePlugin({ username: "alice" });
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();
    expect(buttonHandlers.has("Disconnect")).toBe(true);
    expect(buttonHandlers.has("Connect")).toBe(false);
  });

  it("Connect button click calls openAuthUrl", async () => {
    const plugin = await makePlugin();
    plugin.openAuthUrl = vi.fn().mockResolvedValue(undefined);
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();
    await buttonHandlers.get("Connect")?.();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.openAuthUrl).toHaveBeenCalled();
  });

  it("Disconnect button clears credentials, saves data, and shows notice", async () => {
    const plugin = await makePlugin({ username: "alice" });
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();
    await buttonHandlers.get("Disconnect")?.();
    expect(plugin.data.username).toBeUndefined();
    expect(plugin.data.jwt).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.saveData).toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledWith("Disconnected");
  });
});

describe("PetroglyphSettingTab OneDrive section", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    buttonHandlers.clear();
    textHandlers.clear();
    currentSettingName = "";
  });

  it("shows Connect OneDrive button when not connected", async () => {
    const plugin = await makePlugin();
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();
    expect(buttonHandlers.has("Connect OneDrive")).toBe(true);
    expect(buttonHandlers.has("Disconnect")).toBe(false);
  });

  it("shows connected status and Disconnect button when connected", async () => {
    const plugin = await makePlugin({ oneDriveConnected: true });
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();
    expect(buttonHandlers.has("Connect OneDrive")).toBe(false);
    expect(buttonHandlers.has("Disconnect")).toBe(true);
  });

  it("Connect OneDrive button click calls openOneDriveAuthUrl", async () => {
    const plugin = await makePlugin();
    plugin.openOneDriveAuthUrl = vi.fn().mockResolvedValue(undefined);
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();
    await buttonHandlers.get("Connect OneDrive")?.();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.openOneDriveAuthUrl).toHaveBeenCalled();
  });
});

describe("PetroglyphSettingTab Profiles section", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    buttonHandlers.clear();
    textHandlers.clear();
    currentSettingName = "";
  });

  it("shows the empty state when no profile exists", async () => {
    const plugin = await makePlugin({ username: "alice" });
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    const createEl = vi.spyOn(tab.containerEl, "createEl");
    tab.display();
    expect(createEl).toHaveBeenCalledWith("p", {
      text: "No profiles yet - create one to start syncing",
    });
  });

  it("shows 'Set active' buttons for each profile", async () => {
    const plugin = await makePlugin({ username: "alice" });
    // @ts-expect-error — testing internal data
    plugin._data = {
      ...plugin.data,
      profiles: [
        {
          profileId: "p1",
          name: "Profile 1",
          sourceFolderPath: "/src",
          destinationVaultPath: "/dst",
        },
        {
          profileId: "p2",
          name: "Profile 2",
          sourceFolderPath: "/src2",
          destinationVaultPath: "/dst2",
        },
      ],
    };
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();
    expect(buttonHandlers.has("Set active")).toBe(true);
  });

  it("refuses to submit a new profile with an empty source folder and shows the required message", async () => {
    const plugin = await makePlugin({ username: "alice" });
    plugin.createProfile = vi.fn().mockResolvedValue(undefined);
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();

    await buttonHandlers.get("New Profile")?.();
    await buttonHandlers.get("Save")?.();
    await Promise.resolve();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.createProfile).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledWith("A source folder is required");
  });

  it("submits a new profile with a valid source folder path", async () => {
    const plugin = await makePlugin({ username: "alice" });
    plugin.createProfile = vi.fn().mockResolvedValue(undefined);
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();

    await buttonHandlers.get("New Profile")?.();
    await textHandlers.get("Name")?.("Proofs");
    await textHandlers.get("Source folder path")?.("onyx/Notebooks");
    await textHandlers.get("Destination vault path")?.("proofs");
    await buttonHandlers.get("Save")?.();
    await Promise.resolve();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.createProfile).toHaveBeenCalledWith({
      name: "Proofs",
      sourceFolderPath: "onyx/Notebooks",
      destinationVaultPath: "proofs",
    });
  });

  it("'Set active' button calls setActiveProfile with profile id", async () => {
    const plugin = await makePlugin({ username: "alice" });
    // @ts-expect-error — testing internal data
    plugin._data = {
      ...plugin.data,
      profiles: [
        {
          profileId: "p1",
          name: "Profile 1",
          sourceFolderPath: "/src",
          destinationVaultPath: "/dst",
        },
      ],
    };
    plugin.setActiveProfile = vi.fn().mockResolvedValue(undefined);
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();
    await buttonHandlers.get("Set active")?.();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.setActiveProfile).toHaveBeenCalledWith("p1");
  });

  it("'Edit' modal save calls editProfile with the profile id it rendered", async () => {
    const plugin = await makePlugin({ username: "alice" });
    // @ts-expect-error — testing internal data
    plugin._data = {
      ...plugin.data,
      profiles: [
        {
          profileId: "p1",
          name: "Profile 1",
          sourceFolderPath: "/src",
          destinationVaultPath: "/dst",
        },
      ],
    };
    plugin.editProfile = vi.fn().mockResolvedValue(undefined);
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();

    await buttonHandlers.get("Edit")?.();
    await buttonHandlers.get("Save")?.();
    // The modal hands its save to an async callback the click does not return,
    // so the continuation that re-renders the tab needs one turn to settle.
    await Promise.resolve();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.editProfile).toHaveBeenCalledWith("p1", {
      name: "Profile 1",
      sourceFolderPath: "/src",
      destinationVaultPath: "/dst",
    });
  });

  it("'Delete' confirm calls deleteProfile with the profile id it rendered", async () => {
    const plugin = await makePlugin({ username: "alice" });
    // @ts-expect-error — testing internal data
    plugin._data = {
      ...plugin.data,
      profiles: [
        {
          profileId: "p1",
          name: "Profile 1",
          sourceFolderPath: "/src",
          destinationVaultPath: "/dst",
        },
      ],
    };
    plugin.deleteProfile = vi.fn().mockResolvedValue(undefined);
    const { PetroglyphSettingTab } = await import("./settings.js");
    const tab = new PetroglyphSettingTab({} as App, plugin);
    tab.display();

    // The first click opens the confirm modal, whose own "Delete" button
    // replaces the row's handler under the same label.
    await buttonHandlers.get("Delete")?.();
    await buttonHandlers.get("Delete")?.();
    await Promise.resolve();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.deleteProfile).toHaveBeenCalledWith("p1");
  });
});
