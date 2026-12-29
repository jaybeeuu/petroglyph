import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type { App, PluginManifest } from "obsidian";
import type { FeedEntry } from "./feed.js";
import { readErrorMessage } from "./main.js";
import type { PetroglyphPlugin } from "./main.js";
import type { RecordedFeedVersion } from "./types.js";

// Hoisted so the `obsidian` mock factory can use it: importing `main.js` for its
// recheck delay evaluates that factory before any ordinary module-scope binding.
const Notice = vi.hoisted(() => vi.fn<(message: string) => void>());

/* eslint-disable @typescript-eslint/no-extraneous-class, @typescript-eslint/no-useless-constructor, @typescript-eslint/no-unused-vars, @typescript-eslint/explicit-function-return-type */
vi.mock("obsidian", () => ({
  Notice: Notice,
  Plugin: class {
    constructor(_app: unknown, _manifest: unknown) {}
  },
  PluginSettingTab: class {},
  App: class {},
  Setting: class {},
  Modal: class {
    contentEl = { empty: vi.fn(), createEl: vi.fn(() => ({})) };
    open() {}
    close() {}
  },
  normalizePath: (path: string) => path,
}));
/* eslint-enable @typescript-eslint/no-extraneous-class, @typescript-eslint/no-useless-constructor, @typescript-eslint/no-unused-vars, @typescript-eslint/explicit-function-return-type */

function makeTestJwt(exp: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "test", exp })).toString("base64url");
  return `${header}.${payload}.fakesignature`;
}

function makeTestJwtWithoutExp(): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "test" })).toString("base64url");
  return `${header}.${payload}.fakesignature`;
}

function makeTestJwtWithPayload(payload: unknown): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${encodedPayload}.fakesignature`;
}

async function makePlugin(initialData?: {
  [key: string]: unknown;
}): Promise<{ plugin: PetroglyphPlugin; savedData: { [key: string]: unknown } }> {
  const { PetroglyphPlugin: PluginClass } = await import("./main.js");

  const savedData: { [key: string]: unknown } = {};
  if (initialData !== undefined) {
    savedData["data"] = initialData;
  }

  const plugin = new PluginClass({} as App, {} as PluginManifest);

  plugin.loadData = vi.fn(() => Promise.resolve(savedData["data"] ?? null));
  plugin.saveData = vi.fn((data: unknown) => {
    savedData["data"] = data;
    return Promise.resolve();
  });
  plugin.registerObsidianProtocolHandler = vi.fn();
  plugin.addSettingTab = vi.fn();
  plugin.app = {} as App;

  await plugin.loadPluginData();

  return { plugin, savedData };
}

function makeFeedEntry(overrides: Partial<FeedEntry>): FeedEntry {
  return {
    itemId: "item-1",
    name: "note.pdf",
    relativePath: "",
    mimeType: "application/pdf",
    s3PresignedUrl: "https://s3.example.com/file.pdf",
    createdAt: "2026-04-11T10:00:00Z",
    ...overrides,
  };
}

interface VaultStub {
  adapter: {
    exists: Mock;
    mkdir: Mock;
    readBinary: Mock;
    writeBinary: Mock;
    write: Mock;
  };
}

function makeVaultStub(): VaultStub {
  return {
    adapter: {
      exists: vi.fn(() => Promise.resolve(true)),
      mkdir: vi.fn(() => Promise.resolve()),
      readBinary: vi.fn(() => Promise.resolve(new ArrayBuffer(0))),
      writeBinary: vi.fn(() => Promise.resolve()),
      write: vi.fn(() => Promise.resolve()),
    },
  };
}

/**
 * The path Obsidian's vault adapter actually resolves before it touches the
 * disk. `normalizePath` turns every `\` into `/` and collapses repeats, so a
 * backslash separator climbs the same way a forward slash does. The stub does
 * not normalise, so a test must, to see where a write really lands.
 */
function adapterPath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

/** Every path the adapter was asked to create or write, as Obsidian resolves it. */
function writtenPaths(vault: VaultStub): string[] {
  const calls: unknown[][] = [
    ...vault.adapter.writeBinary.mock.calls,
    ...vault.adapter.write.mock.calls,
    ...vault.adapter.mkdir.mock.calls,
  ];
  return calls.map((call) => adapterPath(String(call[0])));
}

/**
 * A plugin holding one active profile whose destination is the plugin's own
 * state. The server sends none back, so the destination has to be seeded here.
 */
async function makePluginWithDestination(destinationVaultPath: string): Promise<PetroglyphPlugin> {
  const { plugin } = await makePlugin({
    jwt: "jwt-token",
    oneDriveConnected: true,
    activeProfileId: "p1",
    profiles: [
      {
        profileId: "p1",
        name: "Proofs",
        sourceFolderPath: "onyx/proofs",
        destinationVaultPath,
      },
    ],
  });
  return plugin;
}

/**
 * A fetch stub for the URLs one sync touches: the sync trigger, GET /files and
 * the presigned download, so one test can drive the whole write path.
 */
function stubSyncFetch(files: FeedEntry[]): typeof fetch {
  return vi.fn((url: string) => {
    if (url.includes("/sync-trigger")) return Promise.resolve(queuedTrigger());
    if (url.includes("/files")) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ files, nextToken: null }) });
    }
    return Promise.resolve({
      ok: true,
      arrayBuffer: () => Promise.resolve(new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer),
    });
  }) as unknown as typeof fetch;
}

/** A URL that answers with a JSON body. */
function jsonResponse(body: unknown): Response {
  return { ok: true, json: () => Promise.resolve(body) } as unknown as Response;
}

/** A URL that answers with PDF bytes. */
function bytesResponse(): Response {
  return {
    ok: true,
    arrayBuffer: () => Promise.resolve(new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer),
  } as unknown as Response;
}

/** A URL that answers with an error status. */
function failureResponse(status: number): Response {
  return { ok: false, status } as unknown as Response;
}

/** A URL that answers with a status and a JSON body. */
function statusResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

/** A URL that answers with an error status and a body that is not JSON. */
function unparseableResponse(status: number): Response {
  return {
    ok: false,
    status,
    json: () => Promise.reject(new SyntaxError("Unexpected token < in JSON")),
  } as unknown as Response;
}

/** A `/files` page with nothing left to read. */
function emptyFeed(): { files: FeedEntry[]; nextToken: null } {
  return { files: [], nextToken: null };
}

/** The trigger answer a healthy server sends. */
function queuedTrigger(): Response {
  return statusResponse(202, { status: "queued" });
}

/**
 * Stubs `fetch` so the sync trigger answers `trigger` and every other request
 * goes to `answer`. The recorder holds the `/files` URLs the plugin requested,
 * so a test can count the drains.
 */
function stubTriggerFetch(
  trigger: Response,
  answer: (url: string) => Promise<Response>,
): { files: string[] } {
  const files: string[] = [];
  global.fetch = vi.fn((url: string) => {
    if (url.endsWith("/sync-trigger")) return Promise.resolve(trigger);
    if (url.includes("/files")) files.push(url);
    return answer(url);
  }) as unknown as typeof fetch;
  return { files };
}

/** The hard cap on a manual sync's wait for the OneDrive walk, in milliseconds. */
const SYNC_WAIT_CAP_MS = 10_000;

/** Runs a manual sync to completion, waiting out any recheck under fake timers. */
async function runSync(plugin: PetroglyphPlugin): Promise<void> {
  const sync = plugin.syncNow();
  await vi.advanceTimersByTimeAsync(SYNC_WAIT_CAP_MS);
  await sync;
}

describe("openAuthUrl", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("opens the auth URL in a new tab on success", async () => {
    const { plugin } = await makePlugin();
    vi.stubGlobal("window", { open: vi.fn() });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ url: "https://github.com/login/oauth/authorize?..." }),
    });

    await plugin.openAuthUrl();

    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.petroglyph.page/auth/url?returnUri=obsidian%3A%2F%2Fpetroglyph%2Fauth%2Fcallback",
    );
    expect(window.open).toHaveBeenCalledWith(
      "https://github.com/login/oauth/authorize?...",
      "_blank",
    );
  });

  it("shows notice when response is not ok", async () => {
    const { plugin } = await makePlugin();

    global.fetch = vi.fn().mockResolvedValue({ ok: false });

    await plugin.openAuthUrl();

    expect(Notice).toHaveBeenCalledWith("Failed to get auth URL");
  });

  it("shows notice when response body has no url field", async () => {
    const { plugin } = await makePlugin();

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ notUrl: 42 }),
    });

    await plugin.openAuthUrl();

    expect(Notice).toHaveBeenCalledWith("Failed to get auth URL");
  });

  it("shows notice on fetch error", async () => {
    const { plugin } = await makePlugin();

    global.fetch = vi.fn().mockRejectedValue(new Error("network error"));

    await plugin.openAuthUrl();

    expect(Notice).toHaveBeenCalledWith("Failed to get auth URL");
  });
});

describe("loadPluginData / savePluginData", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("merges saved data with defaults", async () => {
    const { plugin } = await makePlugin({
      apiBaseUrl: "https://custom.api",
      username: "bob",
    });

    expect(plugin.data.apiBaseUrl).toBe("https://custom.api");
    expect(plugin.data.username).toBe("bob");
  });

  it("uses defaults when no saved data exists", async () => {
    const { plugin } = await makePlugin();
    expect(plugin.data.apiBaseUrl).toBe("https://api.petroglyph.page");
    expect(plugin.data.jwt).toBeUndefined();
  });

  it("persists data via saveData", async () => {
    const { plugin } = await makePlugin();
    plugin.setCredentials("jwt-token", "refresh-token", "carol");
    await plugin.savePluginData();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.saveData).toHaveBeenCalledWith(expect.objectContaining({ username: "carol" }));
  });
  it("restores the profiles it saved, with their destinations", async () => {
    const { plugin } = await makePlugin({
      profiles: [
        {
          profileId: "p1",
          name: "Proofs",
          sourceFolderPath: "onyx/proofs",
          destinationVaultPath: "twiy-proof",
        },
      ],
    });

    expect(plugin.data.profiles).toEqual([
      {
        profileId: "p1",
        name: "Proofs",
        sourceFolderPath: "onyx/proofs",
        destinationVaultPath: "twiy-proof",
      },
    ]);
  });
});

describe("clearCredentials", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("removes jwt, refreshToken, and username", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      refreshToken: "refresh-token",
      username: "alice",
    });

    plugin.clearCredentials();

    expect(plugin.data.jwt).toBeUndefined();
    expect(plugin.data.refreshToken).toBeUndefined();
    expect(plugin.data.username).toBeUndefined();
  });

  it("resets oneDriveConnected to false", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      refreshToken: "refresh-token",
      username: "alice",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });

    plugin.clearCredentials();

    expect(plugin.data.oneDriveConnected).toBe(false);
  });

  it("preserves apiBaseUrl", async () => {
    const { plugin } = await makePlugin({
      apiBaseUrl: "https://custom.api",
      jwt: "jwt-token",
      refreshToken: "refresh-token",
      username: "alice",
    });

    plugin.clearCredentials();

    expect(plugin.data.apiBaseUrl).toBe("https://custom.api");
  });

  it("clears the status poll interval", async () => {
    const clearIntervalMock = vi.fn();
    vi.stubGlobal("window", {
      ...makeWindowStub(),
      setInterval: vi.fn().mockReturnValue(77),
      clearInterval: clearIntervalMock,
    });

    const { plugin } = await makePlugin();
    plugin.startStatusPolling();

    plugin.clearCredentials();

    expect(clearIntervalMock).toHaveBeenCalledWith(77);
  });
});

function makeWindowStub(): {
  setTimeout: typeof globalThis.setTimeout;
  clearTimeout: typeof globalThis.clearTimeout;
  setInterval: typeof globalThis.setInterval;
  clearInterval: typeof globalThis.clearInterval;
} {
  return {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
}

describe("scheduleRefresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("schedules performRefresh 5 minutes before JWT expiry", async () => {
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    // expires 30 min from now; delay should be 25 min
    const expiresInSeconds = now / 1000 + 30 * 60;
    const jwt = makeTestJwt(expiresInSeconds);

    const { plugin } = await makePlugin();
    const performRefreshSpy = vi.spyOn(plugin, "performRefresh").mockResolvedValue(undefined);

    plugin.scheduleRefresh(jwt);

    expect(performRefreshSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(25 * 60 * 1000 - 1);
    expect(performRefreshSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(performRefreshSpy).toHaveBeenCalledOnce();
  });

  it("shows a notice and does not schedule when the JWT payload has no exp field", async () => {
    const { plugin } = await makePlugin();
    const performRefreshSpy = vi.spyOn(plugin, "performRefresh").mockResolvedValue(undefined);

    plugin.scheduleRefresh(makeTestJwtWithoutExp());

    expect(Notice).toHaveBeenCalledWith("Invalid session token: please sign in again.");
    vi.advanceTimersByTime(999_999_999);
    expect(performRefreshSpy).not.toHaveBeenCalled();
  });

  it("shows a notice and does not schedule when the JWT is malformed", async () => {
    const { plugin } = await makePlugin();
    const performRefreshSpy = vi.spyOn(plugin, "performRefresh").mockResolvedValue(undefined);

    plugin.scheduleRefresh("not-a-jwt");
    plugin.scheduleRefresh("two.parts");
    plugin.scheduleRefresh("four.parts.are.too.many");

    expect(Notice).toHaveBeenCalledWith("Invalid session token: please sign in again.");
    vi.advanceTimersByTime(999_999_999);
    expect(performRefreshSpy).not.toHaveBeenCalled();
  });

  it("shows a notice and does not schedule when the JWT payload is not valid JSON", async () => {
    const { plugin } = await makePlugin();
    const performRefreshSpy = vi.spyOn(plugin, "performRefresh").mockResolvedValue(undefined);

    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const garbagePayload = Buffer.from("{{ not json").toString("base64url");
    plugin.scheduleRefresh(`${header}.${garbagePayload}.fakesignature`);

    expect(Notice).toHaveBeenCalledWith("Invalid session token: please sign in again.");
    vi.advanceTimersByTime(999_999_999);
    expect(performRefreshSpy).not.toHaveBeenCalled();
  });

  it("shows a notice and does not schedule when the JWT payload exp is not a number", async () => {
    const { plugin } = await makePlugin();
    const performRefreshSpy = vi.spyOn(plugin, "performRefresh").mockResolvedValue(undefined);

    plugin.scheduleRefresh(makeTestJwtWithPayload({ sub: "test", exp: "soon" }));

    expect(Notice).toHaveBeenCalledWith("Invalid session token: please sign in again.");
    vi.advanceTimersByTime(999_999_999);
    expect(performRefreshSpy).not.toHaveBeenCalled();
  });

  it("shows a notice and does not schedule when the JWT payload is not an object", async () => {
    const { plugin } = await makePlugin();
    const performRefreshSpy = vi.spyOn(plugin, "performRefresh").mockResolvedValue(undefined);

    plugin.scheduleRefresh(makeTestJwtWithPayload("a string"));

    expect(Notice).toHaveBeenCalledWith("Invalid session token: please sign in again.");
    vi.advanceTimersByTime(999_999_999);
    expect(performRefreshSpy).not.toHaveBeenCalled();
  });
});

describe("performRefresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("calls POST /auth/refresh with refreshToken and updates credentials", async () => {
    const newJwt = makeTestJwt(Math.floor(Date.now() / 1000) + 3600);
    const { plugin } = await makePlugin({
      jwt: "old-jwt",
      refreshToken: "old-refresh",
      username: "alice",
    });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ jwt: newJwt, refreshToken: "new-refresh" }),
    });

    await plugin.performRefresh();

    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.petroglyph.page/auth/refresh",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ refreshToken: "old-refresh" }),
      }),
    );
    expect(plugin.data.jwt).toBe(newJwt);
    expect(plugin.data.refreshToken).toBe("new-refresh");
    expect(plugin.data.username).toBe("alice");
  });

  it("reschedules refresh after successful token refresh", async () => {
    const newJwt = makeTestJwt(Math.floor(Date.now() / 1000) + 3600);
    const { plugin } = await makePlugin({
      jwt: "old-jwt",
      refreshToken: "old-refresh",
      username: "alice",
    });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ jwt: newJwt, refreshToken: "new-refresh" }),
    });

    const scheduleRefreshSpy = vi.spyOn(plugin, "scheduleRefresh").mockImplementation(() => {});
    await plugin.performRefresh();

    expect(scheduleRefreshSpy).toHaveBeenCalledWith(newJwt);
  });

  it("does nothing when no refreshToken is stored", async () => {
    const { plugin } = await makePlugin();
    global.fetch = vi.fn();

    await plugin.performRefresh();

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("does not update credentials when response is not ok", async () => {
    const { plugin } = await makePlugin({
      jwt: "old-jwt",
      refreshToken: "old-refresh",
      username: "alice",
    });

    global.fetch = vi.fn().mockResolvedValue({ ok: false });

    await plugin.performRefresh();

    expect(plugin.data.jwt).toBe("old-jwt");
  });
});

describe("onload with JWT", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("schedules refresh when JWT is present in saved data", async () => {
    const jwt = makeTestJwt(Math.floor(Date.now() / 1000) + 3600);
    const { PetroglyphPlugin } = await import("./main.js");
    const plugin = new PetroglyphPlugin({} as App, {} as PluginManifest);
    plugin.loadData = vi.fn(() =>
      Promise.resolve({
        jwt,
        refreshToken: "r",
        username: "alice",
        apiBaseUrl: "http://localhost:3000",
      }),
    );
    plugin.saveData = vi.fn();
    plugin.registerObsidianProtocolHandler = vi.fn();
    plugin.addSettingTab = vi.fn();
    // @ts-expect-error — minimal stub
    plugin.app = {};

    const scheduleRefreshSpy = vi.spyOn(plugin, "scheduleRefresh").mockImplementation(() => {});

    await plugin.onload();

    expect(scheduleRefreshSpy).toHaveBeenCalledWith(jwt);
  });

  it("does not schedule refresh when no JWT in saved data", async () => {
    const { PetroglyphPlugin } = await import("./main.js");
    const plugin = new PetroglyphPlugin({} as App, {} as PluginManifest);
    plugin.loadData = vi.fn(() => Promise.resolve(null));
    plugin.saveData = vi.fn();
    plugin.registerObsidianProtocolHandler = vi.fn();
    plugin.addSettingTab = vi.fn();
    // @ts-expect-error — minimal stub
    plugin.app = {};

    const scheduleRefreshSpy = vi.spyOn(plugin, "scheduleRefresh").mockImplementation(() => {});

    await plugin.onload();

    expect(scheduleRefreshSpy).not.toHaveBeenCalled();
  });
});

describe("onunload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("cancels pending refresh timeout on unload", async () => {
    const clearTimeoutMock = vi.fn();
    vi.stubGlobal("window", {
      setTimeout: vi.fn().mockReturnValue(42),
      clearTimeout: clearTimeoutMock,
    });

    const { plugin } = await makePlugin();
    plugin.scheduleRefresh(makeTestJwt(Math.floor(Date.now() / 1000) + 3600));

    plugin.onunload();

    expect(clearTimeoutMock).toHaveBeenCalledWith(42);
  });

  it("does not throw when no pending timeout exists", async () => {
    vi.stubGlobal("window", {
      setTimeout: vi.fn(),
      clearTimeout: vi.fn(),
      setInterval: vi.fn(),
      clearInterval: vi.fn(),
    });

    const { plugin } = await makePlugin();

    expect(() => {
      plugin.onunload();
    }).not.toThrow();
  });
});

describe("openOneDriveAuthUrl", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("calls GET /onedrive/auth-url with JWT Bearer and opens the URL", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", refreshToken: "r", username: "alice" });
    vi.stubGlobal("window", { open: vi.fn() });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ url: "https://onedrive.auth.url" }),
    });

    await plugin.openOneDriveAuthUrl();

    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.petroglyph.page/onedrive/auth-url",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer jwt-token" }) as unknown as {
          [key: string]: string;
        },
      }),
    );
    expect(window.open).toHaveBeenCalledWith("https://onedrive.auth.url", "_blank");
  });

  it("shows notice when response is not ok", async () => {
    const { plugin } = await makePlugin();

    global.fetch = vi.fn().mockResolvedValue({ ok: false });

    await plugin.openOneDriveAuthUrl();

    expect(Notice).toHaveBeenCalledWith("Failed to get OneDrive auth URL");
  });

  it("shows notice when response body has no url field", async () => {
    const { plugin } = await makePlugin();

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ notUrl: 42 }),
    });

    await plugin.openOneDriveAuthUrl();

    expect(Notice).toHaveBeenCalledWith("Failed to get OneDrive auth URL");
  });

  it("shows notice on fetch error", async () => {
    const { plugin } = await makePlugin();

    global.fetch = vi.fn().mockRejectedValue(new Error("network error"));

    await plugin.openOneDriveAuthUrl();

    expect(Notice).toHaveBeenCalledWith("Failed to get OneDrive auth URL");
  });
});

describe("handleOneDriveCallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("sets oneDriveConnected=true and oneDriveStatus=connected on success", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", refreshToken: "r", username: "alice" });
    const refreshSettingsUiSpy = vi.spyOn(plugin, "refreshSettingsUi").mockImplementation(() => {});

    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });

    await plugin.handleOneDriveCallback({ code: "abc", state: "xyz" });

    expect(plugin.data.oneDriveConnected).toBe(true);
    expect(plugin.data.oneDriveStatus).toBe("connected");
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.saveData).toHaveBeenCalledWith(
      expect.objectContaining({ oneDriveConnected: true, oneDriveStatus: "connected" }),
    );
    expect(refreshSettingsUiSpy).toHaveBeenCalledOnce();
  });

  it("calls POST /onedrive/connect with JWT Bearer and params", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", refreshToken: "r", username: "alice" });

    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });

    await plugin.handleOneDriveCallback({ code: "abc", state: "xyz" });

    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.petroglyph.page/onedrive/connect",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer jwt-token" }) as unknown as {
          [key: string]: string;
        },
        body: JSON.stringify({ code: "abc", state: "xyz" }),
      }),
    );
  });

  it("prompts for a profile and starts no sync poll when the list is empty", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", refreshToken: "r", username: "alice" });
    const startSyncPolling = vi.spyOn(plugin, "startSyncPolling").mockImplementation(() => {});
    global.fetch = vi.fn((url: string) => {
      if (url.endsWith("/profiles")) return Promise.resolve(jsonResponse([]));
      return Promise.resolve(jsonResponse({ status: "connected" }));
    }) as unknown as typeof fetch;

    await plugin.handleOneDriveCallback({ code: "abc", state: "xyz" });

    expect(Notice).toHaveBeenCalledWith("No profiles yet - create one to start syncing");
    expect(startSyncPolling).not.toHaveBeenCalled();
    expect(plugin.data.oneDriveStatus).toBe("connected_no_profile");
  });

  it("starts the sync poll and claims only the connection when a profile exists", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", refreshToken: "r", username: "alice" });
    const startSyncPolling = vi.spyOn(plugin, "startSyncPolling").mockImplementation(() => {});
    global.fetch = vi.fn((url: string) => {
      if (url.endsWith("/profiles")) {
        return Promise.resolve(
          jsonResponse([
            {
              id: "p1",
              name: "Proofs",
              sourceFolderPath: "onyx/proofs",
              destinationVaultPath: "proofs",
              active: true,
            },
          ]),
        );
      }
      return Promise.resolve(jsonResponse({ status: "connected" }));
    }) as unknown as typeof fetch;

    await plugin.handleOneDriveCallback({ code: "abc", state: "xyz" });

    expect(startSyncPolling).toHaveBeenCalledOnce();
    expect(Notice).toHaveBeenCalledWith("OneDrive connected");
    expect(plugin.data.oneDriveStatus).toBe("connected");
  });

  it("shows notice when response is not ok", async () => {
    const { plugin } = await makePlugin();

    global.fetch = vi.fn().mockResolvedValue({ ok: false });

    await plugin.handleOneDriveCallback({ code: "bad", state: "bad" });

    expect(plugin.data.oneDriveConnected).toBeUndefined();
    expect(Notice).toHaveBeenCalledWith("OneDrive connection failed");
  });

  it("shows notice on fetch error", async () => {
    const { plugin } = await makePlugin();

    global.fetch = vi.fn().mockRejectedValue(new Error("network error"));

    await plugin.handleOneDriveCallback({ code: "err", state: "err" });

    expect(Notice).toHaveBeenCalledWith("OneDrive connection failed");
  });
});

describe("pollStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("calls GET /status with JWT Bearer", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", refreshToken: "r", username: "alice" });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ oneDrive: { connected: true } }),
    });

    await plugin.pollStatus();

    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.petroglyph.page/status",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer jwt-token" }) as unknown as {
          [key: string]: string;
        },
      }),
    );
  });

  it("updates oneDriveConnected from response and saves data", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", refreshToken: "r", username: "alice" });
    const refreshSettingsUiSpy = vi.spyOn(plugin, "refreshSettingsUi").mockImplementation(() => {});

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ oneDrive: { connected: true } }),
    });

    await plugin.pollStatus();

    expect(plugin.data.oneDriveConnected).toBe(true);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.saveData).toHaveBeenCalledWith(
      expect.objectContaining({ oneDriveConnected: true }),
    );
    expect(refreshSettingsUiSpy).toHaveBeenCalledOnce();
  });

  it("refreshes settings when status polling updates oneDriveStatus", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      refreshToken: "r",
      username: "alice",
      oneDriveStatus: "ok",
    });
    const refreshSettingsUiSpy = vi.spyOn(plugin, "refreshSettingsUi").mockImplementation(() => {});

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ oneDriveStatus: "reconnect_required" }),
    });

    await plugin.pollStatus();

    expect(plugin.data.oneDriveStatus).toBe("reconnect_required");
    expect(refreshSettingsUiSpy).toHaveBeenCalledOnce();
  });

  it("does nothing when no JWT is stored", async () => {
    const { plugin } = await makePlugin();

    global.fetch = vi.fn();

    await plugin.pollStatus();

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("reads oneDriveStatus from top-level response field", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      refreshToken: "r",
      username: "alice",
    });
    const refreshSettingsUiSpy = vi.spyOn(plugin, "refreshSettingsUi").mockImplementation(() => {});

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ oneDriveStatus: "connected" }),
    });

    await plugin.pollStatus();

    expect(plugin.data.oneDriveStatus).toBe("connected");
    expect(refreshSettingsUiSpy).toHaveBeenCalledOnce();
  });

  it("clears connected state on 410 and keeps stored profiles, cursors, versions and destinations", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      refreshToken: "r",
      username: "alice",
      oneDriveConnected: true,
      oneDriveStatus: "connected",
      activeProfileId: "profile-1",
      profiles: [
        {
          profileId: "profile-1",
          name: "Proofs",
          sourceFolderPath: "onyx/proofs",
          destinationVaultPath: "proofs",
        },
      ],
      profileDestinations: { "profile-1": "proofs" },
      feedCursors: { "profile-1": "cursor-1" },
      feedEtags: { "profile-1": { "item-1": { eTag: "etag-1", path: "proofs/note.pdf" } } },
    });
    const refreshSettingsUiSpy = vi.spyOn(plugin, "refreshSettingsUi").mockImplementation(() => {});
    global.fetch = vi
      .fn()
      .mockResolvedValue(statusResponse(410, { error: "This profile has been deleted." }));

    await plugin.pollStatus();

    expect(plugin.data.oneDriveConnected).toBe(false);
    expect(plugin.data.oneDriveStatus).toBeUndefined();
    expect(plugin.data.profiles).toEqual([
      {
        profileId: "profile-1",
        name: "Proofs",
        sourceFolderPath: "onyx/proofs",
        destinationVaultPath: "proofs",
      },
    ]);
    expect(plugin.data.profileDestinations).toEqual({ "profile-1": "proofs" });
    expect(plugin.data.feedCursors).toEqual({ "profile-1": "cursor-1" });
    expect(plugin.data.feedEtags).toEqual({
      "profile-1": { "item-1": { eTag: "etag-1", path: "proofs/note.pdf" } },
    });
    expect(refreshSettingsUiSpy).toHaveBeenCalledOnce();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.saveData).toHaveBeenCalledWith(
      expect.objectContaining({ oneDriveConnected: false }),
    );
  });

  it("stops sync polling on 410", async () => {
    const clearIntervalMock = vi.fn();
    vi.stubGlobal("window", {
      ...makeWindowStub(),
      setInterval: vi.fn().mockReturnValue(77),
      clearInterval: clearIntervalMock,
    });
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      refreshToken: "r",
      username: "alice",
      oneDriveConnected: true,
    });
    global.fetch = vi
      .fn()
      .mockResolvedValue(statusResponse(410, { error: "This profile has been deleted." }));
    plugin.startSyncPolling();

    await plugin.pollStatus();

    expect(clearIntervalMock).toHaveBeenCalledWith(77);
  });

  it("silently ignores network errors", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", refreshToken: "r", username: "alice" });

    global.fetch = vi.fn().mockRejectedValue(new Error("network error"));

    await expect(plugin.pollStatus()).resolves.not.toThrow();
  });
});

describe("status polling lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("starts polling interval on load when JWT is present", async () => {
    const jwt = makeTestJwt(Math.floor(Date.now() / 1000) + 3600);
    const { PetroglyphPlugin } = await import("./main.js");
    const plugin = new PetroglyphPlugin({} as App, {} as PluginManifest);
    plugin.loadData = vi.fn(() =>
      Promise.resolve({
        jwt,
        refreshToken: "r",
        username: "alice",
        apiBaseUrl: "http://localhost:3000",
      }),
    );
    plugin.saveData = vi.fn();
    plugin.registerObsidianProtocolHandler = vi.fn();
    plugin.addSettingTab = vi.fn();
    // @ts-expect-error — minimal stub
    plugin.app = {};

    const pollStatusSpy = vi.spyOn(plugin, "pollStatus").mockResolvedValue(undefined);
    vi.spyOn(plugin, "scheduleRefresh").mockImplementation(() => {});

    await plugin.onload();

    expect(pollStatusSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(pollStatusSpy).toHaveBeenCalledOnce();
  });

  it("does not start polling when no JWT on load", async () => {
    const { PetroglyphPlugin } = await import("./main.js");
    const plugin = new PetroglyphPlugin({} as App, {} as PluginManifest);
    plugin.loadData = vi.fn(() => Promise.resolve(null));
    plugin.saveData = vi.fn();
    plugin.registerObsidianProtocolHandler = vi.fn();
    plugin.addSettingTab = vi.fn();
    // @ts-expect-error — minimal stub
    plugin.app = {};

    const pollStatusSpy = vi.spyOn(plugin, "pollStatus").mockResolvedValue(undefined);

    await plugin.onload();

    vi.advanceTimersByTime(60_000 * 10);
    expect(pollStatusSpy).not.toHaveBeenCalled();
  });

  it("does not start a second interval when startStatusPolling is called twice", async () => {
    const setIntervalMock = vi.fn().mockReturnValue(99);
    vi.stubGlobal("window", {
      ...makeWindowStub(),
      setInterval: setIntervalMock,
    });

    const { plugin } = await makePlugin();

    plugin.startStatusPolling();
    plugin.startStatusPolling();

    expect(setIntervalMock).toHaveBeenCalledOnce();
  });

  it("clears polling interval on unload", async () => {
    const clearIntervalMock = vi.fn();
    vi.stubGlobal("window", {
      setTimeout: vi.fn().mockReturnValue(1),
      clearTimeout: vi.fn(),
      setInterval: vi.fn().mockReturnValue(99),
      clearInterval: clearIntervalMock,
    });

    const jwt = makeTestJwt(Math.floor(Date.now() / 1000) + 3600);
    const { PetroglyphPlugin } = await import("./main.js");
    const plugin = new PetroglyphPlugin({} as App, {} as PluginManifest);
    plugin.loadData = vi.fn(() =>
      Promise.resolve({
        jwt,
        refreshToken: "r",
        username: "alice",
        apiBaseUrl: "http://localhost:3000",
      }),
    );
    plugin.saveData = vi.fn();
    plugin.registerObsidianProtocolHandler = vi.fn();
    plugin.addSettingTab = vi.fn();
    // @ts-expect-error — minimal stub
    plugin.app = {};

    vi.spyOn(plugin, "scheduleRefresh").mockImplementation(() => {});

    await plugin.onload();
    plugin.onunload();

    expect(clearIntervalMock).toHaveBeenCalledWith(99);
  });
});

describe("petroglyph/auth/callback URI handler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("registers credentials and starts auth state after successful callback", async () => {
    const { plugin } = await makePlugin();
    const savePluginDataSpy = vi.spyOn(plugin, "savePluginData").mockResolvedValue(undefined);
    const scheduleRefreshSpy = vi.spyOn(plugin, "scheduleRefresh").mockImplementation(() => {});
    const startStatusPollingSpy = vi
      .spyOn(plugin, "startStatusPolling")
      .mockImplementation(() => {});
    const refreshSettingsUiSpy = vi.spyOn(plugin, "refreshSettingsUi").mockImplementation(() => {});

    await plugin.onload();

    const registerProtocolHandler = plugin.registerObsidianProtocolHandler; // eslint-disable-line @typescript-eslint/unbound-method
    const handler = vi
      .mocked(registerProtocolHandler)
      .mock.calls.find((call) => call[0] === "petroglyph/auth/callback")?.[1];

    expect(handler).toBeTypeOf("function");

    await handler?.({
      action: "callback",
      jwt: "jwt-token",
      refreshToken: "refresh-token",
      username: "alice",
    });

    expect(plugin.data.jwt).toBe("jwt-token");
    expect(plugin.data.refreshToken).toBe("refresh-token");
    expect(plugin.data.username).toBe("alice");
    expect(savePluginDataSpy).toHaveBeenCalledOnce();
    expect(scheduleRefreshSpy).toHaveBeenCalledWith("jwt-token");
    expect(startStatusPollingSpy).toHaveBeenCalledOnce();
    expect(refreshSettingsUiSpy).toHaveBeenCalledOnce();
    expect(Notice).toHaveBeenCalledWith("Logged in as @alice");
  });

  it("shows login failed when auth params are missing", async () => {
    const { plugin } = await makePlugin();
    const savePluginDataSpy = vi.spyOn(plugin, "savePluginData").mockResolvedValue(undefined);
    const scheduleRefreshSpy = vi.spyOn(plugin, "scheduleRefresh").mockImplementation(() => {});
    const startStatusPollingSpy = vi
      .spyOn(plugin, "startStatusPolling")
      .mockImplementation(() => {});

    await plugin.onload();

    const registerProtocolHandler = plugin.registerObsidianProtocolHandler; // eslint-disable-line @typescript-eslint/unbound-method
    const handler = vi
      .mocked(registerProtocolHandler)
      .mock.calls.find((call) => call[0] === "petroglyph/auth/callback")?.[1];

    expect(handler).toBeTypeOf("function");

    await handler?.({ action: "callback", jwt: "jwt-token", username: "alice" });

    expect(plugin.data.jwt).toBeUndefined();
    expect(plugin.data.refreshToken).toBeUndefined();
    expect(plugin.data.username).toBeUndefined();
    expect(savePluginDataSpy).not.toHaveBeenCalled();
    expect(scheduleRefreshSpy).not.toHaveBeenCalled();
    expect(startStatusPollingSpy).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledWith("Login failed: missing auth params");
  });
});

describe("oauth/callback URI handler registration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("registers petroglyph/oauth/callback handler on load", async () => {
    const { PetroglyphPlugin } = await import("./main.js");
    const plugin = new PetroglyphPlugin({} as App, {} as PluginManifest);
    plugin.loadData = vi.fn(() => Promise.resolve(null));
    plugin.saveData = vi.fn();
    plugin.registerObsidianProtocolHandler = vi.fn();
    plugin.addSettingTab = vi.fn();
    // @ts-expect-error — minimal stub
    plugin.app = {};

    await plugin.onload();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.registerObsidianProtocolHandler).toHaveBeenCalledWith(
      "petroglyph/oauth/callback",
      expect.any(Function),
    );
  });
});

describe("syncNow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks the server to walk OneDrive before it reads the files feed", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    stubTriggerFetch(queuedTrigger(), () => Promise.resolve(jsonResponse(emptyFeed())));

    await runSync(plugin);

    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.petroglyph.page/profiles/profile-1/sync-trigger",
      {
        method: "POST",
        headers: { Authorization: "Bearer jwt-token" },
      },
    );
    const urls = (global.fetch as Mock).mock.calls.map(([url]) => url as string);
    expect(urls.slice(0, 2)).toEqual([
      "https://api.petroglyph.page/profiles/profile-1/sync-trigger",
      "https://api.petroglyph.page/profiles/profile-1/files",
    ]);
  });

  it("does not claim a sync when the loaded profile list is empty", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([]));
    await plugin.loadProfiles();
    global.fetch = vi.fn();

    await plugin.syncNow();

    expect(Notice).toHaveBeenCalledWith("No profiles yet - create one to start syncing");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("shows the server message and does not drain when the connection needs reconnecting", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const message = "This OneDrive connection can no longer be used. Reconnect OneDrive.";
    const recorder = stubTriggerFetch(
      statusResponse(409, { error: { code: "reconnect_required", message } }),
      () => Promise.resolve(jsonResponse(emptyFeed())),
    );

    await plugin.syncNow();

    expect(Notice).toHaveBeenCalledWith(message);
    expect(recorder.files).toEqual([]);
  });

  it("shows the server message and does not drain when no connection is stored", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const message = "No OneDrive connection is stored for this user.";
    const recorder = stubTriggerFetch(
      statusResponse(409, { error: { code: "no_connection", message } }),
      () => Promise.resolve(jsonResponse(emptyFeed())),
    );

    await plugin.syncNow();

    expect(Notice).toHaveBeenCalledWith(message);
    expect(recorder.files).toEqual([]);
  });

  it("shows the not-connected notice and does not drain when the trigger answers 401", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    // The shared JWT middleware still answers this flat body, with no `code`.
    const recorder = stubTriggerFetch(statusResponse(401, { error: "UNAUTHORIZED" }), () =>
      Promise.resolve(jsonResponse(emptyFeed())),
    );

    await plugin.syncNow();

    expect(Notice).toHaveBeenCalledWith("Not connected. Cannot sync.");
    expect(recorder.files).toEqual([]);
  });

  it("writes the files that land on the first recheck, reports them and stops rechecking", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    let drains = 0;
    const recorder = stubTriggerFetch(queuedTrigger(), (url) => {
      if (!url.includes("/files")) return Promise.resolve(bytesResponse());
      drains += 1;
      return Promise.resolve(
        jsonResponse(
          drains === 1
            ? emptyFeed()
            : {
                files: [
                  makeFeedEntry({ itemId: "item-1", name: "one.pdf" }),
                  makeFeedEntry({ itemId: "item-2", name: "two.pdf" }),
                ],
                nextToken: null,
              },
        ),
      );
    });

    await runSync(plugin);

    expect(vault.adapter.writeBinary).toHaveBeenCalledWith(
      "handwritten/one.pdf",
      expect.any(Uint8Array),
    );
    expect(Notice).toHaveBeenCalledWith("Sync complete: 2 files");
    // The file arrived on the first recheck, so the second one is never made.
    expect(recorder.files).toHaveLength(2);
  });

  it("reports that files will arrive on the next poll when the rechecks stay empty", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const recorder = stubTriggerFetch(queuedTrigger(), () =>
      Promise.resolve(jsonResponse(emptyFeed())),
    );

    await runSync(plugin);

    expect(Notice).toHaveBeenCalledWith("Sync requested - new files will arrive on the next poll");
    expect(Notice).not.toHaveBeenCalledWith(expect.stringContaining("Sync complete"));
    // One first drain plus the two rechecks, which is the whole cap.
    expect(recorder.files).toHaveLength(3);
  });

  it("stops the rechecks and writes nothing when the plugin unloads mid-wait", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    const recorder = stubTriggerFetch(queuedTrigger(), (url) => {
      if (!url.includes("/files")) return Promise.resolve(bytesResponse());
      return Promise.resolve(jsonResponse(emptyFeed()));
    });

    const sync = plugin.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.files).toHaveLength(1);

    plugin.onunload();
    await vi.advanceTimersByTimeAsync(SYNC_WAIT_CAP_MS);
    await sync;

    expect(recorder.files).toHaveLength(1);
    expect(vault.adapter.writeBinary).not.toHaveBeenCalled();
    expect(Notice).not.toHaveBeenCalled();
  });

  it("spaces its rechecks 2500ms apart", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const recorder = stubTriggerFetch(queuedTrigger(), () =>
      Promise.resolve(jsonResponse(emptyFeed())),
    );

    const sync = plugin.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.files).toHaveLength(1);

    // Step by literals, not the exported constant: the clock would otherwise
    // read whatever the constant holds and never see a changed delay.
    await vi.advanceTimersByTimeAsync(2499);
    expect(recorder.files).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(recorder.files).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(SYNC_WAIT_CAP_MS);
    await sync;
    expect(recorder.files).toHaveLength(3);
  });

  it("drains nothing and reports nothing when the plugin unloads during the trigger", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const files: string[] = [];
    let answerTrigger: (response: Response) => void = () => undefined;
    global.fetch = vi.fn((url: string) => {
      if (url.endsWith("/sync-trigger")) {
        return new Promise<Response>((resolve) => {
          answerTrigger = resolve;
        });
      }
      files.push(url);
      return Promise.resolve(jsonResponse(emptyFeed()));
    }) as unknown as typeof fetch;

    const sync = plugin.syncNow();
    await vi.advanceTimersByTimeAsync(0);

    plugin.onunload();
    answerTrigger(queuedTrigger());
    await vi.advanceTimersByTimeAsync(SYNC_WAIT_CAP_MS);
    await sync;

    expect(files).toEqual([]);
    expect(Notice).not.toHaveBeenCalled();
  });

  it("does not report a sync that lands while the plugin unloads during the first drain", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    const files: string[] = [];
    let answerDrain: (response: Response) => void = () => undefined;
    global.fetch = vi.fn((url: string) => {
      if (url.endsWith("/sync-trigger")) return Promise.resolve(queuedTrigger());
      if (url.includes("/files")) {
        files.push(url);
        return new Promise<Response>((resolve) => {
          answerDrain = resolve;
        });
      }
      return Promise.resolve(bytesResponse());
    }) as unknown as typeof fetch;

    const sync = plugin.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(files).toHaveLength(1);

    plugin.onunload();
    answerDrain(
      jsonResponse({
        files: [makeFeedEntry({ itemId: "item-1", name: "one.pdf" })],
        nextToken: null,
      }),
    );
    await vi.advanceTimersByTimeAsync(SYNC_WAIT_CAP_MS);
    await sync;

    // The drain that was already in flight finishes, but nothing is reported
    // and no further page is requested.
    expect(files).toHaveLength(1);
    expect(Notice).not.toHaveBeenCalled();
  });

  it("writes the recheck's files but reports nothing when the plugin unloads during that write", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const vault = makeVaultStub();
    // The unload lands after the drain reached the file, so the write lands but
    // the report must not.
    vault.adapter.writeBinary = vi.fn(() => {
      plugin.onunload();
      return Promise.resolve();
    });
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    let drains = 0;
    stubTriggerFetch(queuedTrigger(), (url) => {
      if (!url.includes("/files")) return Promise.resolve(bytesResponse());
      drains += 1;
      return Promise.resolve(
        jsonResponse(
          drains === 1
            ? emptyFeed()
            : { files: [makeFeedEntry({ itemId: "item-1", name: "one.pdf" })], nextToken: null },
        ),
      );
    });

    const sync = plugin.syncNow();
    await vi.advanceTimersByTimeAsync(SYNC_WAIT_CAP_MS);
    await sync;

    expect(vault.adapter.writeBinary).toHaveBeenCalledWith(
      "handwritten/one.pdf",
      expect.any(Uint8Array),
    );
    expect(Notice).not.toHaveBeenCalled();
  });

  it("reports nothing when the plugin unloads during the log flush", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    // The drain has finished by the time the log reaches the adapter, so this is
    // the last moment an unload can arrive before the notice.
    const logAdapter = {
      read: () => Promise.resolve(""),
      rename: () => Promise.resolve(),
      append: () => {
        plugin.onunload();
        return Promise.resolve();
      },
    };
    // @ts-expect-error — minimal stub
    plugin.app = { vault: { adapter: logAdapter } };
    stubTriggerFetch(queuedTrigger(), () => Promise.resolve(jsonResponse(emptyFeed())));

    const sync = plugin.syncNow();
    await vi.advanceTimersByTimeAsync(SYNC_WAIT_CAP_MS);
    await sync;

    expect(Notice).not.toHaveBeenCalled();
  });

  it("ignores a second click while the first sync is still waiting", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    let drains = 0;
    const recorder = stubTriggerFetch(queuedTrigger(), (url) => {
      if (!url.includes("/files")) return Promise.resolve(bytesResponse());
      drains += 1;
      return Promise.resolve(jsonResponse(emptyFeed()));
    });

    const first = plugin.syncNow();
    const second = plugin.syncNow();
    await vi.advanceTimersByTimeAsync(SYNC_WAIT_CAP_MS);
    await Promise.all([first, second]);

    // The second click makes no drain of its own.
    expect(drains).toBe(3);
    expect(recorder.files).toHaveLength(3);
    expect(Notice).toHaveBeenCalledTimes(1);
    expect(Notice).toHaveBeenCalledWith("Sync requested - new files will arrive on the next poll");
  });

  it("writes and reports nothing after unload when the button was double-clicked", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    let drains = 0;
    // The walk lands a file after the two empty drains of a single sync.
    const recorder = stubTriggerFetch(queuedTrigger(), (url) => {
      if (!url.includes("/files")) return Promise.resolve(bytesResponse());
      drains += 1;
      return Promise.resolve(
        jsonResponse(
          drains <= 2
            ? emptyFeed()
            : { files: [makeFeedEntry({ itemId: "item-1", name: "one.pdf" })], nextToken: null },
        ),
      );
    });

    const first = plugin.syncNow();
    const second = plugin.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.files).toHaveLength(1);

    plugin.onunload();
    await vi.advanceTimersByTimeAsync(SYNC_WAIT_CAP_MS);
    await Promise.all([first, second]);

    expect(recorder.files).toHaveLength(1);
    expect(vault.adapter.writeBinary).not.toHaveBeenCalled();
    expect(Notice).not.toHaveBeenCalled();
  });

  it("shows one notice and still drains when the trigger fails", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const files: string[] = [];
    global.fetch = vi.fn((url: string) => {
      if (url.endsWith("/sync-trigger")) return Promise.reject(new Error("offline"));
      files.push(url);
      return Promise.resolve(jsonResponse(emptyFeed()));
    }) as unknown as typeof fetch;

    await runSync(plugin);

    // The failure is logged, not notified: the drain's outcome is the report.
    expect(Notice).toHaveBeenCalledTimes(1);
    expect(Notice).toHaveBeenCalledWith(
      "Sync request failed - new files will arrive on the next poll",
    );
    expect(files).toHaveLength(3);
  });

  it("shows one notice when the trigger answers a 409 the plugin cannot act on", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const recorder = stubTriggerFetch(
      statusResponse(409, { error: { code: "conflict", message: "The walk is already running." } }),
      () => Promise.resolve(jsonResponse(emptyFeed())),
    );

    await runSync(plugin);

    expect(Notice).toHaveBeenCalledTimes(1);
    expect(Notice).toHaveBeenCalledWith(
      "Sync request failed - new files will arrive on the next poll",
    );
    // A bare conflict leaves the feed worth draining.
    expect(recorder.files).toHaveLength(3);
  });

  it("frees the manual-sync slot when the drain throws", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    plugin.saveData = vi.fn(() => Promise.reject(new Error("disk full")));
    const recorder = stubTriggerFetch(queuedTrigger(), () =>
      Promise.resolve(jsonResponse(emptyFeed())),
    );

    await expect(plugin.syncNow()).rejects.toThrow("disk full");
    const drainedBeforeThrow = recorder.files.length;

    plugin.saveData = vi.fn(() => Promise.resolve());
    await runSync(plugin);

    // A second click still drains, so the thrown sync did not keep the slot.
    expect(recorder.files.length).toBeGreaterThan(drainedBeforeThrow);
    expect(Notice).toHaveBeenCalledTimes(1);
  });

  it("does not reach the API when OneDrive is not connected", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: false,
    });
    global.fetch = vi.fn();

    await plugin.syncNow();

    expect(global.fetch).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledWith("Not connected. Cannot sync.");
  });

  it("asks for a profile and reaches no API when no profile is active", async () => {
    // A connection with no profile has nothing to sync, and the plugin must not
    // invent a profile id to scope the feed cursor to.
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
    });
    global.fetch = vi.fn();

    await plugin.syncNow();

    expect(global.fetch).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledWith("No profiles yet - create one to start syncing");
  });

  it("shows an error notice when the feed request is rejected", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    stubTriggerFetch(queuedTrigger(), () => Promise.resolve(failureResponse(500)));

    await plugin.syncNow();

    expect(Notice).toHaveBeenCalledWith("Sync failed: error fetching files");
    expect(Notice).not.toHaveBeenCalledWith(expect.stringContaining("Sync complete"));
  });

  it("shows an error notice when the feed payload does not match the contract", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    stubTriggerFetch(queuedTrigger(), () =>
      Promise.resolve(jsonResponse({ files: [{ itemId: "item-1" }], nextToken: null })),
    );

    await plugin.syncNow();

    expect(Notice).toHaveBeenCalledWith("Sync failed: invalid files list");
  });

  it("shows a network error notice when the feed request throws", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    stubTriggerFetch(queuedTrigger(), () => Promise.reject(new Error("offline")));

    await plugin.syncNow();

    expect(Notice).toHaveBeenCalledWith("Sync failed: network or server error");
  });

  it("stops without draining when the profile is deleted, so a deleted profile is never emptied", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const recorder = stubTriggerFetch(
      statusResponse(410, {
        error: { code: "profile_deleted", message: "This profile has been deleted." },
      }),
      () => Promise.resolve(jsonResponse(emptyFeed())),
    );

    await plugin.syncNow();

    expect(Notice).toHaveBeenCalledWith("Sync stopped: this profile was deleted");
    expect(recorder.files).toEqual([]);
  });

  it("stops on a 410, keeps the stored cursor and says the profile was deleted", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedCursors: { "profile-1": "cursor-1" },
    });
    let feedRequests = 0;
    stubTriggerFetch(queuedTrigger(), (url) => {
      if (!url.includes("/files")) return Promise.resolve(bytesResponse());
      feedRequests += 1;
      return Promise.resolve(failureResponse(410));
    });

    await plugin.syncNow();

    // A deleted profile is not an empty one: the drain stops, says why, and
    // leaves the cursor where it was so nothing already written is forgotten.
    expect(Notice).toHaveBeenCalledWith("Sync stopped: this profile was deleted");
    expect(feedRequests).toBe(1);
    expect(plugin.data.feedCursors?.["profile-1"]).toBe("cursor-1");
  });

  it("keeps the stored cursor when a rejected cursor is followed by a 410", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedCursors: { "profile-1": "stale-cursor" },
    });
    let feedRequests = 0;
    stubTriggerFetch(queuedTrigger(), (url) => {
      if (!url.includes("/files")) return Promise.resolve(bytesResponse());
      feedRequests += 1;
      return Promise.resolve(failureResponse(feedRequests === 1 ? 400 : 410));
    });

    await plugin.syncNow();

    // The 400 only drops the cursor from the next request. The profile turned
    // out to be deleted, so the stored cursor is still the one already written.
    expect(Notice).toHaveBeenCalledWith("Sync stopped: this profile was deleted");
    expect(feedRequests).toBe(2);
    expect(plugin.data.feedCursors?.["profile-1"]).toBe("stale-cursor");
  });
});

describe("feed sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not drain the feed when the loaded profile list is empty", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([]));
    await plugin.loadProfiles();
    global.fetch = vi.fn();

    await plugin.performSync();

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("does not drain the feed when no profile is active", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
    });
    global.fetch = vi.fn();

    await plugin.performSync();

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("requests nothing and keeps the stored cursor when no profile is known", async () => {
    const { plugin } = await makePlugin({
      activeProfileId: "",
      jwt: "jwt-token",
      oneDriveConnected: true,
      feedCursors: { "profile-1": "cursor-1" },
    });
    global.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse(emptyFeed())),
    ) as unknown as typeof fetch;

    await plugin.performSync();

    // Profile ids are UUIDs, so there is no id to fall back to: a request for
    // "default" would answer 404 on every interval, so no request is made.
    expect(global.fetch).not.toHaveBeenCalled();
    expect(plugin.data.feedCursors?.["profile-1"]).toBe("cursor-1");
  });

  it("stops polling a deleted profile on a deleted drain and adopts the promoted live profile while /status stays 200", async () => {
    const setIntervalMock = vi.fn().mockReturnValue(101);
    const clearIntervalMock = vi.fn();
    vi.stubGlobal("window", {
      ...makeWindowStub(),
      setInterval: setIntervalMock,
      clearInterval: clearIntervalMock,
    });
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profiles: [
        {
          profileId: "profile-1",
          name: "Deleted",
          sourceFolderPath: "old",
          destinationVaultPath: "old",
          active: true,
        },
        {
          profileId: "profile-2",
          name: "Live",
          sourceFolderPath: "live",
          destinationVaultPath: "live",
          active: false,
        },
      ],
      profileDestinations: { "profile-1": "old", "profile-2": "live" },
    });
    const feedRequests: string[] = [];
    global.fetch = vi.fn((url: string) => {
      if (url.endsWith("/status")) {
        return Promise.resolve(
          statusResponse(200, { oneDrive: { connected: true }, oneDriveStatus: "connected" }),
        );
      }
      if (url.endsWith("/profiles")) {
        return Promise.resolve(
          jsonResponse([
            { profileId: "profile-2", name: "Live", sourceFolderPath: "live", active: true },
          ]),
        );
      }
      if (url.includes("/profiles/profile-1/files")) {
        feedRequests.push(url);
        return Promise.resolve(failureResponse(410));
      }
      if (url.includes("/profiles/profile-2/files")) {
        feedRequests.push(url);
        return Promise.resolve(jsonResponse(emptyFeed()));
      }
      return Promise.resolve(failureResponse(404));
    }) as unknown as typeof fetch;

    plugin.startSyncPolling();
    await plugin.pollStatus();
    const refreshSettingsUiSpy = vi.spyOn(plugin, "refreshSettingsUi").mockImplementation(() => {});
    await plugin.performSync();
    await plugin.performSync();

    expect(plugin.data.oneDriveConnected).toBe(true);
    expect(plugin.data.activeProfileId).toBe("profile-2");
    expect(feedRequests).toHaveLength(2);
    expect(feedRequests[0]).toContain("/profiles/profile-1/files");
    expect(feedRequests[1]).toContain("/profiles/profile-2/files");
    expect(clearIntervalMock).toHaveBeenCalledWith(101);
    expect(setIntervalMock).toHaveBeenCalledTimes(2);
    expect(refreshSettingsUiSpy).toHaveBeenCalledOnce();
  });

  it("writes each feed file into the vault under its relative path", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });

    const mockPdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    global.fetch = vi.fn((url) => {
      if (typeof url === "string" && url.includes("/files")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              files: [
                {
                  itemId: "item-1",
                  name: "note.pdf",
                  relativePath: "notes/2026",
                  mimeType: "application/pdf",
                  s3PresignedUrl: "https://s3.example.com/file.pdf",
                  createdAt: "2026-04-11T10:00:00Z",
                },
              ],
              nextToken: null,
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        arrayBuffer: () => Promise.resolve(mockPdfBytes.buffer),
      });
    }) as unknown as typeof fetch;

    const mockVault = {
      adapter: {
        exists: vi.fn(() => Promise.resolve(false)),
        mkdir: vi.fn(() => Promise.resolve()),
        readBinary: vi.fn(() => Promise.resolve(new ArrayBuffer(0))),
        writeBinary: vi.fn(() => Promise.resolve()),
        write: vi.fn(() => Promise.resolve()),
      },
    };

    // @ts-expect-error — minimal stub
    plugin.app = { vault: mockVault };

    await plugin.performSync();

    expect(mockVault.adapter.writeBinary).toHaveBeenCalledWith(
      "handwritten/notes/2026/note.pdf",
      expect.any(Uint8Array),
    );
    expect(mockVault.adapter.write).toHaveBeenCalledWith(
      "handwritten/notes/2026/note.md",
      expect.stringContaining("source: onedrive"),
    );
  });

  it("creates the destination folder before writing", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });

    global.fetch = vi.fn((url) => {
      if (typeof url === "string" && url.includes("/files")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              files: [
                {
                  itemId: "item-1",
                  name: "note.pdf",
                  relativePath: "subfolder",
                  mimeType: "application/pdf",
                  s3PresignedUrl: "https://s3.example.com/file.pdf",
                  createdAt: "2026-04-11T10:00:00Z",
                },
              ],
              nextToken: null,
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
      });
    }) as unknown as typeof fetch;

    const mockVault = {
      adapter: {
        exists: vi.fn(() => Promise.resolve(false)),
        mkdir: vi.fn(() => Promise.resolve()),
        readBinary: vi.fn(() => Promise.resolve(new ArrayBuffer(0))),
        writeBinary: vi.fn(() => Promise.resolve()),
        write: vi.fn(() => Promise.resolve()),
      },
    };

    // @ts-expect-error — minimal stub
    plugin.app = { vault: mockVault };

    await plugin.performSync();

    expect(mockVault.adapter.mkdir).toHaveBeenCalledWith("handwritten/subfolder");
  });

  it("leaves an already-current file untouched", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });

    const currentBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    global.fetch = vi.fn((url) => {
      if (typeof url === "string" && url.includes("/files")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              files: [
                {
                  itemId: "item-1",
                  name: "note.pdf",
                  relativePath: "",
                  mimeType: "application/pdf",
                  s3PresignedUrl: "https://s3.example.com/file.pdf",
                  createdAt: "2026-04-11T10:00:00Z",
                },
              ],
              nextToken: null,
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        arrayBuffer: () => Promise.resolve(currentBytes.buffer),
      });
    }) as unknown as typeof fetch;

    const mockVault = {
      adapter: {
        exists: vi.fn(() => Promise.resolve(true)),
        mkdir: vi.fn(() => Promise.resolve()),
        readBinary: vi.fn(() => Promise.resolve(currentBytes.buffer)),
        writeBinary: vi.fn(() => Promise.resolve()),
        write: vi.fn(() => Promise.resolve()),
      },
    };

    // @ts-expect-error — minimal stub
    plugin.app = { vault: mockVault };

    await plugin.performSync();

    expect(mockVault.adapter.writeBinary).not.toHaveBeenCalled();
    expect(mockVault.adapter.write).not.toHaveBeenCalled();
  });

  it("pages through the feed using nextToken", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });

    let callCount = 0;
    global.fetch = vi.fn((url) => {
      if (typeof url === "string" && url.includes("/files")) {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                files: [
                  {
                    itemId: "item-1",
                    name: "note1.pdf",
                    relativePath: "",
                    mimeType: "application/pdf",
                    s3PresignedUrl: "https://s3.example.com/file1.pdf",
                    createdAt: "2026-04-11T10:00:00Z",
                  },
                ],
                nextToken: "page-2-cursor",
              }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              files: [
                {
                  itemId: "item-2",
                  name: "note2.pdf",
                  relativePath: "",
                  mimeType: "application/pdf",
                  s3PresignedUrl: "https://s3.example.com/file2.pdf",
                  createdAt: "2026-04-11T11:00:00Z",
                },
              ],
              nextToken: null,
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
      });
    }) as unknown as typeof fetch;

    const mockVault = {
      adapter: {
        exists: vi.fn(() => Promise.resolve(true)),
        mkdir: vi.fn(() => Promise.resolve()),
        readBinary: vi.fn(() => Promise.resolve(new ArrayBuffer(0))),
        writeBinary: vi.fn(() => Promise.resolve()),
        write: vi.fn(() => Promise.resolve()),
      },
    };

    // @ts-expect-error — minimal stub
    plugin.app = { vault: mockVault };

    await plugin.performSync();

    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.petroglyph.page/profiles/profile-1/files?nextToken=page-2-cursor",
      expect.anything(),
    );
    expect(mockVault.adapter.writeBinary).toHaveBeenCalledTimes(2);
  });

  it("pages from the stored cursor for the active profile", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "p2",
      profileDestinations: { p2: "handwritten" },
      feedCursors: { p2: "after-p2" },
    });
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ files: [], nextToken: null }),
    });

    await plugin.performSync();

    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.petroglyph.page/profiles/p2/files?nextToken=after-p2",
      expect.anything(),
    );
  });

  it("clears a rejected cursor and re-pages from the head of the feed", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedCursors: { "profile-1": "stale-cursor" },
    });

    const requestedUrls: string[] = [];
    global.fetch = vi.fn((url) => {
      if (typeof url !== "string" || !url.includes("/files")) {
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
        });
      }
      requestedUrls.push(url);
      if (url.includes("nextToken=stale-cursor")) {
        return Promise.resolve({ ok: false, status: 400 });
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            files: [
              {
                itemId: "item-1",
                name: "note.pdf",
                relativePath: "",
                mimeType: "application/pdf",
                s3PresignedUrl: "https://s3.example.com/file.pdf",
                createdAt: "2026-04-11T10:00:00Z",
              },
            ],
            nextToken: null,
          }),
      });
    }) as unknown as typeof fetch;

    const mockVault = {
      adapter: {
        exists: vi.fn(() => Promise.resolve(true)),
        mkdir: vi.fn(() => Promise.resolve()),
        readBinary: vi.fn(() => Promise.resolve(new ArrayBuffer(0))),
        writeBinary: vi.fn(() => Promise.resolve()),
        write: vi.fn(() => Promise.resolve()),
      },
    };

    // @ts-expect-error — minimal stub
    plugin.app = { vault: mockVault };

    await plugin.performSync();

    expect(requestedUrls).toEqual([
      "https://api.petroglyph.page/profiles/profile-1/files?nextToken=stale-cursor",
      "https://api.petroglyph.page/profiles/profile-1/files",
    ]);
    expect(mockVault.adapter.writeBinary).toHaveBeenCalledWith(
      "handwritten/note.pdf",
      expect.any(Uint8Array),
    );
  });

  it("resets once when the server rejects a cursor from an older internal format", async () => {
    // A cursor the server minted before the change log existed: base64url of
    // {profileId, itemId}. The plugin never reads it — it is an opaque string —
    // so a format change on the server is a 400, and the drain restarts once
    // from the head of the feed.
    const legacyCursor = Buffer.from(
      JSON.stringify({ profileId: "default", itemId: "item-1" }),
      "utf8",
    ).toString("base64url");
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedCursors: { "profile-1": legacyCursor },
    });

    const requestedUrls: string[] = [];
    global.fetch = vi.fn((url) => {
      if (typeof url !== "string" || !url.includes("/files")) {
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
        });
      }
      requestedUrls.push(url);
      if (url.includes(`nextToken=${legacyCursor}`)) {
        return Promise.resolve({ ok: false, status: 400 });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyFeed()) });
    }) as unknown as typeof fetch;

    await plugin.performSync();

    expect(requestedUrls).toEqual([
      `https://api.petroglyph.page/profiles/profile-1/files?nextToken=${legacyCursor}`,
      "https://api.petroglyph.page/profiles/profile-1/files",
    ]);
    expect(plugin.data.feedCursors?.["profile-1"]).toBeUndefined();
  });

  it("gives up rather than looping when a cursor is rejected twice", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedCursors: { "profile-1": "stale-cursor" },
    });
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 400 });

    await plugin.performSync();

    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps the stored cursor when a poll returns no files, and sends it on the next poll", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedCursors: { "profile-1": "old-cursor" },
    });
    const requestedUrls: string[] = [];
    global.fetch = vi.fn((url) => {
      if (typeof url === "string" && url.includes("/files")) {
        requestedUrls.push(url);
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ files: [], nextToken: null }),
        });
      }
      return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
    }) as unknown as typeof fetch;

    await plugin.performSync();
    expect(plugin.data.feedCursors?.["profile-1"]).toBe("old-cursor");

    await plugin.performSync();

    expect(requestedUrls).toEqual([
      "https://api.petroglyph.page/profiles/profile-1/files?nextToken=old-cursor",
      "https://api.petroglyph.page/profiles/profile-1/files?nextToken=old-cursor",
    ]);
  });

  it("keeps the mid-feed cursor when a later page fails", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    let callCount = 0;
    global.fetch = vi.fn((url) => {
      if (typeof url === "string" && url.includes("/files")) {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ files: [], nextToken: "page-2-cursor" }),
          });
        }
        return Promise.resolve({ ok: false, status: 500 });
      }
      return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
    }) as unknown as typeof fetch;

    await plugin.performSync();

    expect(plugin.data.feedCursors?.["profile-1"]).toBe("page-2-cursor");
  });

  it("gives up when the feed cursor never advances", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ files: [], nextToken: "same-cursor" }),
    });

    const { MAX_FEED_PAGES } = await import("./main.js");
    await plugin.performSync();

    expect(global.fetch).toHaveBeenCalledTimes(MAX_FEED_PAGES);
  });
});

describe("destination vault path", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("writes under the active profile's destination, not another profile's", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "p-active",
      profiles: [
        {
          profileId: "p-inactive",
          name: "Archive",
          sourceFolderPath: "onyx/archive",
          destinationVaultPath: "archive",
        },
        {
          profileId: "p-active",
          name: "Proofs",
          sourceFolderPath: "onyx/proofs",
          destinationVaultPath: "twiy-proof",
        },
      ],
    });
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    global.fetch = stubSyncFetch([makeFeedEntry({ name: "note.pdf", relativePath: "notes" })]);

    await plugin.performSync();

    expect(writtenPaths(vault)).toEqual(["twiy-proof/notes/note.pdf", "twiy-proof/notes/note.md"]);
  });

  it("writes the file and its companion note under the profile's destination", async () => {
    const plugin = await makePluginWithDestination("twiy-proof");
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    global.fetch = stubSyncFetch([makeFeedEntry({ name: "note.pdf", relativePath: "notes/2026" })]);

    await plugin.performSync();

    expect(vault.adapter.writeBinary).toHaveBeenCalledWith(
      "twiy-proof/notes/2026/note.pdf",
      expect.any(Uint8Array),
    );
    expect(vault.adapter.write).toHaveBeenCalledWith(
      "twiy-proof/notes/2026/note.md",
      expect.any(String),
    );
  });

  it("writes under the destination from profileDestinations when the cached profile has no mirror", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "p1",
      profileDestinations: { p1: "map-folder" },
      profiles: [
        {
          profileId: "p1",
          name: "Proofs",
          sourceFolderPath: "onyx/proofs",
          destinationVaultPath: "",
        },
      ],
    });
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    global.fetch = stubSyncFetch([makeFeedEntry({ name: "note.pdf", relativePath: "notes/2026" })]);

    await plugin.performSync();

    expect(writtenPaths(vault)).toEqual([
      "map-folder/notes/2026/note.pdf",
      "map-folder/notes/2026/note.md",
    ]);
  });

  it("writes nothing and reports a missing destination when the profile has no stored destination", async () => {
    const plugin = await makePluginWithDestination("");
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    global.fetch = stubSyncFetch([makeFeedEntry({ name: "note.pdf", relativePath: "notes/2026" })]);

    await plugin.syncNow();

    expect(writtenPaths(vault)).toEqual([]);
    expect(Notice).toHaveBeenCalledWith("Sync failed: destination is missing or outside the vault");
  });

  it("shows the missing-destination notice once across repeated sync polls", async () => {
    const plugin = await makePluginWithDestination("");
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    global.fetch = vi.fn();

    await plugin.performSync();
    await plugin.performSync();

    expect(writtenPaths(vault)).toEqual([]);
    expect(Notice).toHaveBeenCalledTimes(1);
    expect(Notice).toHaveBeenCalledWith("Sync failed: destination is missing or outside the vault");
  });

  it("normalises slashes around the destination", async () => {
    const plugin = await makePluginWithDestination("//twiy-proof//");
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    global.fetch = stubSyncFetch([makeFeedEntry({ name: "note.pdf", relativePath: "notes" })]);

    await plugin.performSync();

    expect(vault.adapter.writeBinary).toHaveBeenCalledWith(
      "twiy-proof/notes/note.pdf",
      expect.any(Uint8Array),
    );
  });

  it("writes nothing when the destination escapes the vault", async () => {
    const plugin = await makePluginWithDestination("../outside");
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    global.fetch = stubSyncFetch([makeFeedEntry({ name: "note.pdf", relativePath: "notes" })]);

    await plugin.syncNow();

    expect(writtenPaths(vault)).toEqual([]);
    expect(Notice).toHaveBeenCalledWith("Sync failed: destination is missing or outside the vault");
  });

  it.each(["..\\x", "..\\..", "a\\..\\..\\b", "../..", "a/../../b", "..\\../x"])(
    "writes nothing when the destination %j escapes through any separator",
    async (destinationVaultPath) => {
      const plugin = await makePluginWithDestination(destinationVaultPath);
      const vault = makeVaultStub();
      // @ts-expect-error — minimal stub
      plugin.app = { vault };
      global.fetch = stubSyncFetch([makeFeedEntry({ name: "note.pdf", relativePath: "notes" })]);

      await plugin.syncNow();

      expect(writtenPaths(vault)).toEqual([]);
      expect(Notice).toHaveBeenCalledWith(
        "Sync failed: destination is missing or outside the vault",
      );
    },
  );

  it("writes a nested destination as a folder inside the vault", async () => {
    const plugin = await makePluginWithDestination("notes/sub");
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    global.fetch = stubSyncFetch([makeFeedEntry({ name: "note.pdf", relativePath: "2026" })]);

    await plugin.performSync();

    expect(writtenPaths(vault)).toEqual(["notes/sub/2026/note.pdf", "notes/sub/2026/note.md"]);
  });

  it("writes nothing for a feed entry whose relative path escapes the vault", async () => {
    const plugin = await makePluginWithDestination("twiy-proof");
    const vault = makeVaultStub();
    // @ts-expect-error — minimal stub
    plugin.app = { vault };
    global.fetch = stubSyncFetch([makeFeedEntry({ name: "note.pdf", relativePath: "../../etc" })]);

    await plugin.syncNow();

    expect(writtenPaths(vault)).toEqual([]);
    expect(Notice).toHaveBeenCalledWith("Sync failed: 1 of 1 files failed");
  });
});

describe("failed downloads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reports how many files failed to download", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    stubTriggerFetch(queuedTrigger(), (url) => {
      if (url.includes("/files")) {
        return Promise.resolve(
          jsonResponse({
            files: [
              makeFeedEntry({ itemId: "item-1", s3PresignedUrl: "https://s3.example.com/ok.pdf" }),
              makeFeedEntry({
                itemId: "item-2",
                s3PresignedUrl: "https://s3.example.com/lost.pdf",
              }),
            ],
            nextToken: null,
          }),
        );
      }
      if (url === "https://s3.example.com/lost.pdf") {
        return Promise.resolve(failureResponse(403));
      }
      return Promise.resolve(bytesResponse());
    });
    // @ts-expect-error — minimal stub
    plugin.app = { vault: makeVaultStub() };

    await plugin.syncNow();

    expect(Notice).toHaveBeenCalledWith("Sync complete: 1 file, 1 failed");
  });

  it("reports a failed sync when every download fails", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    stubTriggerFetch(queuedTrigger(), (url) => {
      if (url.includes("/files")) {
        return Promise.resolve(
          jsonResponse({
            files: [
              makeFeedEntry({ itemId: "item-1", s3PresignedUrl: "https://s3.example.com/one.pdf" }),
              makeFeedEntry({ itemId: "item-2", s3PresignedUrl: "https://s3.example.com/two.pdf" }),
            ],
            nextToken: null,
          }),
        );
      }
      return Promise.resolve(failureResponse(403));
    });
    // @ts-expect-error — minimal stub
    plugin.app = { vault: makeVaultStub() };

    await plugin.syncNow();

    expect(Notice).toHaveBeenCalledWith("Sync failed: 2 of 2 files failed");
  });

  it("counts a vault write error as a failed file", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    stubTriggerFetch(queuedTrigger(), (url) =>
      Promise.resolve(
        url.includes("/files")
          ? jsonResponse({ files: [makeFeedEntry({})], nextToken: null })
          : bytesResponse(),
      ),
    );
    const vault = makeVaultStub();
    vault.adapter.writeBinary = vi.fn(() => Promise.reject(new Error("disk full")));
    // @ts-expect-error — minimal stub
    plugin.app = { vault };

    await plugin.syncNow();

    expect(Notice).toHaveBeenCalledWith("Sync failed: 1 of 1 files failed");
  });

  it("reports completion with the count when every file syncs", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    stubTriggerFetch(queuedTrigger(), (url) =>
      Promise.resolve(
        url.includes("/files")
          ? jsonResponse({ files: [makeFeedEntry({})], nextToken: null })
          : bytesResponse(),
      ),
    );
    // @ts-expect-error — minimal stub
    plugin.app = { vault: makeVaultStub() };

    await plugin.syncNow();

    expect(Notice).toHaveBeenCalledWith("Sync complete: 1 file");
  });

  it("does not advance the cursor past a page whose files failed", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const filesRequests: string[] = [];
    global.fetch = vi.fn((url: string) => {
      if (url.includes("/files")) {
        filesRequests.push(url);
        return Promise.resolve(
          jsonResponse({ files: [makeFeedEntry({})], nextToken: "page-2-cursor" }),
        );
      }
      return Promise.resolve(failureResponse(403));
    }) as unknown as typeof fetch;
    // @ts-expect-error — minimal stub
    plugin.app = { vault: makeVaultStub() };

    await plugin.performSync();

    expect(filesRequests).toEqual(["https://api.petroglyph.page/profiles/profile-1/files"]);
    expect(plugin.data.feedCursors?.["profile-1"]).toBeUndefined();
  });

  it("keeps the earlier cursor when a later page has failed files", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    let page = 0;
    global.fetch = vi.fn((url: string) => {
      if (url.includes("/files")) {
        page += 1;
        return Promise.resolve(
          jsonResponse(
            page === 1
              ? { files: [], nextToken: "page-2-cursor" }
              : { files: [makeFeedEntry({})], nextToken: "page-3-cursor" },
          ),
        );
      }
      return Promise.resolve(failureResponse(403));
    }) as unknown as typeof fetch;
    // @ts-expect-error — minimal stub
    plugin.app = { vault: makeVaultStub() };

    await plugin.performSync();

    expect(plugin.data.feedCursors?.["profile-1"]).toBe("page-2-cursor");
  });
});

describe("sync poller", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("starts sync polling when oneDrive is connected on load", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    global.fetch = vi.fn().mockResolvedValue(
      jsonResponse([
        {
          profileId: "profile-1",
          name: "Proofs",
          sourceFolderPath: "onyx/proofs",
          destinationVaultPath: "proofs",
          active: true,
        },
      ]),
    ) as unknown as typeof fetch;

    const setIntervalSpy = vi.spyOn(window, "setInterval");
    await plugin.onload();

    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 5 * 60 * 1000);
  });

  it("does not start sync polling when the loaded profile list is empty", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([])) as unknown as typeof fetch;

    const setIntervalSpy = vi.spyOn(window, "setInterval");
    await plugin.onload();

    const syncCalls = setIntervalSpy.mock.calls.filter((call) => call[1] === 5 * 60 * 1000);
    expect(syncCalls).toHaveLength(0);
  });

  it("does not start sync polling when oneDrive is not connected", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: false,
    });

    const setIntervalSpy = vi.spyOn(window, "setInterval");
    await plugin.onload();

    const syncCalls = setIntervalSpy.mock.calls.filter((call) => call[1] === 5 * 60 * 1000);
    expect(syncCalls).toHaveLength(0);
  });

  it("stops sync polling on unload", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });

    const clearIntervalSpy = vi.spyOn(window, "clearInterval");
    await plugin.onload();
    plugin.onunload();

    expect(clearIntervalSpy).toHaveBeenCalled();
  });

  it("starts sync polling when OneDrive is connected via callback", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
    });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    });

    const setIntervalSpy = vi.spyOn(window, "setInterval");

    await plugin.handleOneDriveCallback({ code: "auth-code", state: "state" });

    const syncCalls = setIntervalSpy.mock.calls.filter((call) => call[1] === 5 * 60 * 1000);
    expect(syncCalls.length).toBeGreaterThan(0);
  });
});

describe("loadProfiles", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does nothing when no jwt is set", async () => {
    const { plugin } = await makePlugin();
    global.fetch = vi.fn();
    await plugin.loadProfiles();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("fetches GET /profiles and stores profiles in data", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });

    const mockProfiles = [
      {
        profileId: "p1",
        name: "Profile 1",
        sourceFolderPath: "/src",
        destinationVaultPath: "/dst",
        active: true,
      },
    ];
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockProfiles),
    });

    await plugin.loadProfiles();

    expect(plugin.data.profiles).toHaveLength(1);
    expect(plugin.data.profiles?.[0]?.name).toBe("Profile 1");
  });

  it("keeps the cursor of every profile the server still lists", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      feedCursors: { p1: "token1", p2: "token2" },
    });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve([
          {
            profileId: "p1",
            name: "Profile 1",
            sourceFolderPath: "/src",
            destinationVaultPath: "/dst",
            active: false,
          },
          {
            profileId: "p2",
            name: "Profile 2",
            sourceFolderPath: "/src2",
            destinationVaultPath: "/dst2",
            active: true,
          },
        ]),
    });

    await plugin.loadProfiles();

    expect(plugin.data.feedCursors).toEqual({ p1: "token1", p2: "token2" });
  });

  it("removes stale change tokens for deleted profile IDs", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      feedCursors: { p1: "token1", p2: "token2" },
    });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve([
          {
            profileId: "p1",
            name: "Profile 1",
            sourceFolderPath: "/src",
            destinationVaultPath: "/dst",
          },
        ]),
    });

    await plugin.loadProfiles();

    expect(plugin.data.feedCursors?.["p1"]).toBe("token1");
    expect(plugin.data.feedCursors?.["p2"]).toBeUndefined();
  });

  it("syncs activeProfileId from the profile returned with active: true", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve([
          {
            profileId: "p1",
            name: "Profile 1",
            sourceFolderPath: "/src",
            destinationVaultPath: "/dst",
            active: false,
          },
          {
            profileId: "p2",
            name: "Profile 2",
            sourceFolderPath: "/src2",
            destinationVaultPath: "/dst2",
            active: true,
          },
        ]),
    });

    await plugin.loadProfiles();

    expect(plugin.data.activeProfileId).toBe("p2");
  });

  it("does not overwrite activeProfileId when no profile is active in API response", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", activeProfileId: "p1" });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve([
          {
            profileId: "p1",
            name: "Profile 1",
            sourceFolderPath: "/src",
            destinationVaultPath: "/dst",
            active: false,
          },
        ]),
    });

    await plugin.loadProfiles();

    expect(plugin.data.activeProfileId).toBe("p1");
  });

  it("keeps the stored destination when the server lists the profile without one", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      profiles: [
        {
          profileId: "p1",
          name: "Profile 1",
          sourceFolderPath: "/src",
          destinationVaultPath: "twiy-proof",
        },
      ],
    });
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve([{ profileId: "p1", name: "Profile 1", sourceFolderPath: "/src" }]),
    });

    await plugin.loadProfiles();

    expect(plugin.data.profiles).toEqual([
      {
        profileId: "p1",
        name: "Profile 1",
        sourceFolderPath: "/src",
        destinationVaultPath: "twiy-proof",
        active: false,
      },
    ]);
  });

  it("keeps a destination through a list read that omits its profile", async () => {
    const { plugin, savedData } = await makePlugin({
      jwt: "jwt-token",
      profiles: [
        {
          profileId: "p1",
          name: "Proofs",
          sourceFolderPath: "onyx/proofs",
          destinationVaultPath: "twiy-proof",
        },
      ],
    });
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([]));

    await plugin.loadProfiles();

    // The list omits the profile, so its row is gone; the destination that row
    // carried must not go with it.
    const persisted: unknown = savedData["data"];
    expect(persisted).toMatchObject({ profileDestinations: { p1: "twiy-proof" } });

    global.fetch = vi
      .fn()
      .mockResolvedValue(
        jsonResponse([{ profileId: "p1", name: "Proofs", sourceFolderPath: "onyx/proofs" }]),
      );

    await plugin.loadProfiles();

    expect(plugin.data.profiles).toEqual([
      {
        profileId: "p1",
        name: "Proofs",
        sourceFolderPath: "onyx/proofs",
        destinationVaultPath: "twiy-proof",
        active: false,
      },
    ]);
  });

  it("saves plugin data after fetching profiles", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve([
          { profileId: "p1", name: "P1", sourceFolderPath: "/s", destinationVaultPath: "/d" },
        ]),
    });

    await plugin.loadProfiles();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.saveData).toHaveBeenCalled();
  });

  it("ignores non-ok responses", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });

    global.fetch = vi.fn().mockResolvedValue({ ok: false });

    await plugin.loadProfiles();

    expect(plugin.data.profiles).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.saveData).not.toHaveBeenCalled();
  });
});

describe("setActiveProfile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does nothing when no jwt is set", async () => {
    const { plugin } = await makePlugin();
    global.fetch = vi.fn();
    await plugin.setActiveProfile("p1");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("PUTs the id a profile loaded from the server carries", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn((url: string) => {
      if (url.endsWith("/profiles")) {
        return Promise.resolve(
          jsonResponse([
            {
              profileId: "p1",
              name: "Proofs",
              sourceFolderPath: "onyx/proofs",
              destinationVaultPath: "twiy-proof",
              active: false,
            },
          ]),
        );
      }
      return Promise.resolve({ ok: true } as unknown as Response);
    }) as unknown as typeof fetch;

    await plugin.loadProfiles();
    const loadedProfileId = plugin.data.profiles?.[0]?.profileId ?? "";
    await plugin.setActiveProfile(loadedProfileId);

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/profiles/p1"),
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ active: true }),
      }),
    );
    expect(plugin.data.activeProfileId).toBe("p1");
  });

  it("calls PUT /profiles/{id} with active: true", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue({ ok: true });

    await plugin.setActiveProfile("p1");

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/profiles/p1"),
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ active: true }),
      }),
    );
  });

  it("stores activeProfileId in data and saves", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue({ ok: true });

    await plugin.setActiveProfile("p1");

    expect(plugin.data.activeProfileId).toBe("p1");
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(plugin.saveData).toHaveBeenCalledWith(
      expect.objectContaining({ activeProfileId: "p1" }),
    );
  });

  it("shows notice on failure", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue({ ok: false });

    await plugin.setActiveProfile("p1");

    expect(Notice).toHaveBeenCalledWith("Failed to set active profile");
    expect(plugin.data.activeProfileId).toBeUndefined();
  });

  it("shows the server's message, so a 409 reads differently from a 404", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(statusResponse(404, { error: "Profile not found" }))
      .mockResolvedValueOnce(
        statusResponse(409, {
          error: "Cannot deactivate the active profile; activate another profile instead",
        }),
      ) as unknown as typeof fetch;

    await plugin.setActiveProfile("missing");
    await plugin.setActiveProfile("p1");

    const [notFoundNotice, conflictNotice] = Notice.mock.calls.map((call) => call[0]);
    expect(notFoundNotice).toContain("Profile not found");
    expect(conflictNotice).toContain("Cannot deactivate the active profile");
    expect(conflictNotice).not.toBe(notFoundNotice);
  });

  it("shows a readable message for a 401 instead of the middleware's code", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue(statusResponse(401, { error: "UNAUTHORIZED" }));

    await plugin.setActiveProfile("p1");

    expect(Notice).toHaveBeenCalledWith(
      "Failed to set active profile: session expired; sign in again",
    );
  });

  it("keeps the generic notice when the body is not JSON", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue(unparseableResponse(404));

    await plugin.setActiveProfile("p1");

    expect(Notice).toHaveBeenCalledWith("Failed to set active profile");
  });
});

describe("activeProfileId persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("loads activeProfileId from saved data", async () => {
    const { plugin } = await makePlugin({ activeProfileId: "p42" });
    expect(plugin.data.activeProfileId).toBe("p42");
  });
});

describe("createProfile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does nothing when no jwt is set", async () => {
    const { plugin } = await makePlugin();
    global.fetch = vi.fn();
    await plugin.createProfile({
      name: "New",
      sourceFolderPath: "/src",
      destinationVaultPath: "/dst",
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("calls POST /profiles with the profile data", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve([]),
    });

    await plugin.createProfile({
      name: "My Profile",
      sourceFolderPath: "/src",
      destinationVaultPath: "/dst",
    });

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/profiles"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ name: "My Profile", sourceFolderPath: "/src" }),
      }),
    );
  });

  it("keeps the destination the user typed in plugin data", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ profileId: "p1" }))
      .mockResolvedValueOnce(
        jsonResponse([{ profileId: "p1", name: "My Profile", sourceFolderPath: "src" }]),
      );

    await plugin.createProfile({
      name: "My Profile",
      sourceFolderPath: "src",
      destinationVaultPath: "twiy-proof",
    });

    expect(plugin.data.profiles?.[0]?.destinationVaultPath).toBe("twiy-proof");
  });

  it("records the destination before the list read saves plugin data", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    const savedSnapshots: unknown[] = [];
    plugin.saveData = vi.fn((data: unknown) => {
      savedSnapshots.push(data);
      return Promise.resolve();
    });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ profileId: "p1" }))
      .mockResolvedValueOnce(
        jsonResponse([{ profileId: "p1", name: "My Profile", sourceFolderPath: "src" }]),
      );

    await plugin.createProfile({
      name: "My Profile",
      sourceFolderPath: "src",
      destinationVaultPath: "twiy-proof",
    });

    expect(savedSnapshots[0]).toMatchObject({ profileDestinations: { p1: "twiy-proof" } });
  });

  it("says the profile was created when saving its destination fails locally", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ profileId: "p1" }))
      .mockResolvedValueOnce(
        jsonResponse([{ profileId: "p1", name: "My Profile", sourceFolderPath: "src" }]),
      );
    plugin.saveData = vi.fn(() => Promise.reject(new Error("disk full")));

    await plugin.createProfile({
      name: "My Profile",
      sourceFolderPath: "src",
      destinationVaultPath: "twiy-proof",
    });

    expect(Notice).toHaveBeenCalledWith(
      "Profile created, but its destination was not saved locally",
    );
  });

  it("saves the destination the user typed when the profile list fails", async () => {
    const { plugin, savedData } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ profileId: "p1" }))
      .mockResolvedValueOnce(failureResponse(500));

    await plugin.createProfile({
      name: "My Profile",
      sourceFolderPath: "src",
      destinationVaultPath: "twiy-proof",
    });

    const persisted: unknown = savedData["data"];
    expect(persisted).toMatchObject({
      profiles: [expect.objectContaining({ profileId: "p1", destinationVaultPath: "twiy-proof" })],
    });
  });

  it("saves the destination the user typed when the profile list omits the new profile", async () => {
    const { plugin, savedData } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ profileId: "p1" }))
      .mockResolvedValueOnce(jsonResponse([]));

    await plugin.createProfile({
      name: "My Profile",
      sourceFolderPath: "src",
      destinationVaultPath: "twiy-proof",
    });

    const persisted: unknown = savedData["data"];
    expect(persisted).toMatchObject({
      profiles: [expect.objectContaining({ profileId: "p1", destinationVaultPath: "twiy-proof" })],
    });
  });

  it("calls loadProfiles after successful creation", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    const mockProfiles = [
      {
        profileId: "p1",
        name: "My Profile",
        sourceFolderPath: "/src",
      },
    ];
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ profileId: "p1" }))
      .mockResolvedValueOnce(jsonResponse(mockProfiles));

    await plugin.createProfile({
      name: "My Profile",
      sourceFolderPath: "/src",
      destinationVaultPath: "/dst",
    });

    expect(plugin.data.profiles).toHaveLength(1);
  });

  it("starts the sync poll when the first profile is created", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", oneDriveConnected: true });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ profileId: "p1" }))
      .mockResolvedValueOnce(
        jsonResponse([
          { profileId: "p1", name: "My Profile", sourceFolderPath: "/src", active: true },
        ]),
      );
    const setIntervalSpy = vi.spyOn(window, "setInterval");

    await plugin.createProfile({
      name: "My Profile",
      sourceFolderPath: "/src",
      destinationVaultPath: "/dst",
    });

    const syncCalls = setIntervalSpy.mock.calls.filter((call) => call[1] === 5 * 60 * 1000);
    expect(syncCalls).toHaveLength(1);
  });

  it("starts no sync poll when the created profile is not active", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", oneDriveConnected: true });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ profileId: "p1" }))
      .mockResolvedValueOnce(
        jsonResponse([
          { profileId: "p1", name: "My Profile", sourceFolderPath: "/src", active: false },
        ]),
      );
    const setIntervalSpy = vi.spyOn(window, "setInterval");

    await plugin.createProfile({
      name: "My Profile",
      sourceFolderPath: "/src",
      destinationVaultPath: "/dst",
    });

    const syncCalls = setIntervalSpy.mock.calls.filter((call) => call[1] === 5 * 60 * 1000);
    expect(syncCalls).toHaveLength(0);
  });

  it("shows notice and does not call loadProfiles on API failure", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue({ ok: false });

    await plugin.createProfile({
      name: "Fail",
      sourceFolderPath: "/s",
      destinationVaultPath: "/d",
    });

    expect(Notice).toHaveBeenCalledWith("Failed to create profile");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("shows the server's message when the server rejects the profile", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue(statusResponse(400, { error: "name is required" }));

    await plugin.createProfile({
      name: "",
      sourceFolderPath: "/s",
      destinationVaultPath: "/d",
    });

    expect(Notice).toHaveBeenCalledWith("Failed to create profile: name is required");
  });
});

describe("editProfile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does nothing when no jwt is set", async () => {
    const { plugin } = await makePlugin();
    global.fetch = vi.fn();
    await plugin.editProfile("p1", { name: "Updated" });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("calls PUT /profiles/{id} with the updates", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });

    await plugin.editProfile("p1", { name: "Updated Name", sourceFolderPath: "/new-src" });

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/profiles/p1"),
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ name: "Updated Name", sourceFolderPath: "/new-src" }),
      }),
    );
  });

  it("sends only the fields the profile carries, never a destination", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      profiles: [
        { profileId: "p1", name: "P1", sourceFolderPath: "src", destinationVaultPath: "old" },
      ],
    });
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([]));

    await plugin.editProfile("p1", {
      name: "Renamed",
      sourceFolderPath: "src2",
      destinationVaultPath: "twiy-proof",
    });

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/profiles/p1"),
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ name: "Renamed", sourceFolderPath: "src2" }),
      }),
    );
  });

  it("keeps a destination edit in plugin data", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      profiles: [
        { profileId: "p1", name: "P1", sourceFolderPath: "src", destinationVaultPath: "old" },
      ],
    });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse([{ profileId: "p1", name: "P1", sourceFolderPath: "src" }]),
      );

    await plugin.editProfile("p1", { destinationVaultPath: "twiy-proof" });

    expect(plugin.data.profiles?.[0]?.destinationVaultPath).toBe("twiy-proof");
  });

  it("keeps a destination edit when the list read omits the profile", async () => {
    const { plugin, savedData } = await makePlugin({
      jwt: "jwt-token",
      profiles: [
        {
          profileId: "p1",
          name: "Proofs",
          sourceFolderPath: "onyx/proofs",
          destinationVaultPath: "old",
        },
      ],
    });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse([]));

    await plugin.editProfile("p1", { name: "Proofs", destinationVaultPath: "twiy-proof" });

    const persisted: unknown = savedData["data"];
    expect(persisted).toMatchObject({ profileDestinations: { p1: "twiy-proof" } });

    global.fetch = vi
      .fn()
      .mockResolvedValue(
        jsonResponse([{ profileId: "p1", name: "Proofs", sourceFolderPath: "onyx/proofs" }]),
      );

    await plugin.loadProfiles();

    expect(plugin.data.profiles?.[0]?.destinationVaultPath).toBe("twiy-proof");
  });

  it("calls loadProfiles after successful edit", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    const updatedProfiles = [
      {
        profileId: "p1",
        name: "Updated Name",
        sourceFolderPath: "/new-src",
        destinationVaultPath: "/dst",
      },
    ];
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(updatedProfiles) });

    await plugin.editProfile("p1", { name: "Updated Name" });

    expect(plugin.data.profiles?.[0]?.name).toBe("Updated Name");
  });

  it("shows notice and does not call loadProfiles on API failure", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue({ ok: false });

    await plugin.editProfile("p1", { name: "Fail" });

    expect(Notice).toHaveBeenCalledWith("Failed to edit profile");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("shows the server's message, so a 409 reads differently from a 404", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(statusResponse(404, { error: "Profile not found" }))
      .mockResolvedValueOnce(
        statusResponse(409, {
          error: "Cannot deactivate the active profile; activate another profile instead",
        }),
      ) as unknown as typeof fetch;

    await plugin.editProfile("missing", { name: "Renamed" });
    await plugin.editProfile("p1", { name: "Renamed" });

    const [notFoundNotice, conflictNotice] = Notice.mock.calls.map((call) => call[0]);
    expect(notFoundNotice).toContain("Profile not found");
    expect(conflictNotice).toContain("Cannot deactivate the active profile");
    expect(conflictNotice).not.toBe(notFoundNotice);
  });

  it("keeps the generic notice when the body is not JSON", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue(unparseableResponse(409));

    await plugin.editProfile("p1", { name: "Fail" });

    expect(Notice).toHaveBeenCalledWith("Failed to edit profile");
  });
});

describe("deleteProfile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does nothing when no jwt is set", async () => {
    const { plugin } = await makePlugin();
    global.fetch = vi.fn();
    await plugin.deleteProfile("p1");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("calls DELETE /profiles/{id}", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });

    await plugin.deleteProfile("p1");

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/profiles/p1"),
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("calls loadProfiles after successful deletion", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      profiles: [
        { profileId: "p1", name: "P1", sourceFolderPath: "/s", destinationVaultPath: "/d" },
        { profileId: "p2", name: "P2", sourceFolderPath: "/s2", destinationVaultPath: "/d2" },
      ],
    });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve([
            { profileId: "p2", name: "P2", sourceFolderPath: "/s2", destinationVaultPath: "/d2" },
          ]),
      });

    await plugin.deleteProfile("p1");

    expect(plugin.data.profiles).toHaveLength(1);
    expect(plugin.data.profiles?.[0]?.profileId).toBe("p2");
  });

  it("drops the destination of the profile it deletes, and keeps the other one", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      profiles: [
        { profileId: "p1", name: "P1", sourceFolderPath: "src", destinationVaultPath: "old" },
        { profileId: "p2", name: "P2", sourceFolderPath: "src2", destinationVaultPath: "kept" },
      ],
    });
    // A stale list still answers with the row the DELETE just removed.
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(
        jsonResponse([
          { profileId: "p1", name: "P1", sourceFolderPath: "src" },
          { profileId: "p2", name: "P2", sourceFolderPath: "src2" },
        ]),
      );

    await plugin.deleteProfile("p1");

    expect(plugin.data.profiles).toEqual([
      {
        profileId: "p1",
        name: "P1",
        sourceFolderPath: "src",
        destinationVaultPath: "",
        active: false,
      },
      {
        profileId: "p2",
        name: "P2",
        sourceFolderPath: "src2",
        destinationVaultPath: "kept",
        active: false,
      },
    ]);
  });

  it("clears activeProfileId when the active profile is deleted", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", activeProfileId: "p1" });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([]) });

    await plugin.deleteProfile("p1");

    expect(plugin.data.activeProfileId).toBeUndefined();
  });

  it("does not clear activeProfileId when a different profile is deleted", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token", activeProfileId: "p2" });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([]) });

    await plugin.deleteProfile("p1");

    expect(plugin.data.activeProfileId).toBe("p2");
  });

  it("shows notice and does not call loadProfiles on API failure", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue({ ok: false });

    await plugin.deleteProfile("p1");

    expect(Notice).toHaveBeenCalledWith("Failed to delete profile");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("shows the server's message, so a 409 reads differently from a 404", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(statusResponse(404, { error: "Profile not found" }))
      .mockResolvedValueOnce(
        statusResponse(409, { error: "Cannot delete a profile that is still syncing" }),
      ) as unknown as typeof fetch;

    await plugin.deleteProfile("missing");
    await plugin.deleteProfile("p1");

    const [notFoundNotice, conflictNotice] = Notice.mock.calls.map((call) => call[0]);
    expect(notFoundNotice).toContain("Profile not found");
    expect(conflictNotice).toContain("Cannot delete a profile that is still syncing");
    expect(conflictNotice).not.toBe(notFoundNotice);
  });

  it("keeps the generic notice when the body is not JSON", async () => {
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    global.fetch = vi.fn().mockResolvedValue(unparseableResponse(404));

    await plugin.deleteProfile("p1");

    expect(Notice).toHaveBeenCalledWith("Failed to delete profile");
  });
});

describe("readErrorMessage", () => {
  it("reads the flat shape the profile routes answer with", () => {
    expect(readErrorMessage({ error: "Profile not found" })).toBe("Profile not found");
  });

  it("reads the structured envelope", () => {
    expect(readErrorMessage({ error: { code: "conflict", message: "Already active" } })).toBe(
      "Already active",
    );
  });

  it("turns the middleware's UNAUTHORIZED code into something a user can act on", () => {
    expect(readErrorMessage({ error: "UNAUTHORIZED" })).toBe("session expired; sign in again");
  });

  it("keeps a 401 message that is prose rather than a code", () => {
    expect(readErrorMessage({ error: "Invalid refresh token" })).toBe("Invalid refresh token");
  });

  it("returns null for a body of neither shape", () => {
    const bodies: unknown[] = [
      undefined,
      null,
      "text",
      [],
      {},
      { error: "" },
      { error: {} },
      { error: { code: "conflict" } },
      { error: 42 },
    ];

    for (const body of bodies) expect(readErrorMessage(body)).toBeNull();
  });
});

describe("state-changed emissions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("runs a handler that re-subscribes during the emission only once", async () => {
    const { plugin } = await makePlugin();
    const handler = vi.fn();
    let resubscriptions = 0;
    const resubscribing = (): void => {
      handler();
      // Mirrors the settings tab, which re-registers itself while rendering.
      // Capped so the buggy implementation fails the assertion instead of
      // recursing until the stack overflows.
      if (resubscriptions < 5) {
        resubscriptions += 1;
        plugin.on("state-changed", resubscribing);
      }
    };
    plugin.on("state-changed", resubscribing);

    plugin.refreshSettingsUi();

    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("diagnostics log", () => {
  /** An in-memory vault adapter that keeps the log file in `files`. */
  function createLogSink(): {
    files: { [path: string]: string };
    adapter: {
      append: (path: string, data: string) => Promise<void>;
      read: (path: string) => Promise<string>;
      rename: (fromPath: string, toPath: string) => Promise<void>;
    };
  } {
    const files: { [path: string]: string } = {};
    return {
      files,
      adapter: {
        append: (path, data) => {
          files[path] = `${files[path] ?? ""}${data}`;
          return Promise.resolve();
        },
        read: (path) => Promise.resolve(files[path] ?? ""),
        rename: (fromPath, toPath) => {
          files[toPath] = files[fromPath] ?? "";
          files[fromPath] = "";
          return Promise.resolve();
        },
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("leaves a line naming itemId, status, and byte count when a download fails", async () => {
    const { LOG_PATH } = await import("./log.js");
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });

    global.fetch = vi.fn((url) => {
      if (
        typeof url === "string" &&
        url.startsWith("https://api.petroglyph.page/profiles/profile-1/files")
      ) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              files: [
                {
                  itemId: "item-1",
                  name: "note.pdf",
                  relativePath: "",
                  mimeType: "application/pdf",
                  s3PresignedUrl:
                    "https://petroglyph.blob.core.windows.net/files/note.pdf?sig=capability-secret",
                  createdAt: "2026-04-11T10:00:00Z",
                },
              ],
              nextToken: null,
            }),
        });
      }
      return Promise.resolve({ ok: false, status: 403 });
    }) as unknown as typeof fetch;

    const files: { [path: string]: string } = {};
    const adapter = {
      exists: vi.fn(() => Promise.resolve(true)),
      mkdir: vi.fn(() => Promise.resolve()),
      readBinary: vi.fn(() => Promise.resolve(new ArrayBuffer(0))),
      writeBinary: vi.fn(() => Promise.resolve()),
      write: vi.fn(() => Promise.resolve()),
      append: (path: string, data: string) => {
        files[path] = `${files[path] ?? ""}${data}`;
        return Promise.resolve();
      },
      read: (path: string) => Promise.resolve(files[path] ?? ""),
      rename: (fromPath: string, toPath: string) => {
        files[toPath] = files[fromPath] ?? "";
        files[fromPath] = "";
        return Promise.resolve();
      },
    };
    // @ts-expect-error — minimal stub
    plugin.app = { vault: { adapter } };

    await plugin.performSync();

    const written = files[LOG_PATH] ?? "";
    expect(written).toContain("ERROR download download failed");
    expect(written).toContain("itemId=item-1");
    expect(written).toContain("status=403");
    expect(written).toContain("bytes=0");
    expect(written).not.toContain("capability-secret");
  });

  it("logs the startup state a fresh session needs", async () => {
    const { LOG_PATH } = await import("./log.js");
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());

    const { plugin } = await makePlugin({
      apiBaseUrl: "https://api.example.com",
      jwt: "jwt-token",
      oneDriveConnected: true,
      oneDriveStatus: "connected",
      activeProfileId: "profile-2",
      profileDestinations: { "profile-2": "handwritten" },
      feedCursors: { "profile-2": "cursor-1" },
    });

    const files: { [path: string]: string } = {};
    const adapter = {
      append: (path: string, data: string) => {
        files[path] = `${files[path] ?? ""}${data}`;
        return Promise.resolve();
      },
      read: (path: string) => Promise.resolve(files[path] ?? ""),
      rename: () => Promise.resolve(),
    };
    // @ts-expect-error — minimal stub
    plugin.app = { vault: { adapter } };

    await plugin.onload();

    const written = files[LOG_PATH] ?? "";
    expect(written).toContain("INFO startup plugin loaded");
    expect(written).toContain("apiBaseUrl=https://api.example.com");
    expect(written).toContain("activeProfileId=profile-2");
    expect(written).toContain("oneDriveStatus=connected");
    expect(written).toContain("cursors=1");
    expect(written).not.toContain("jwt-token");
  });
  it("logs why a token refresh could not reach the API", async () => {
    const { LOG_PATH } = await import("./log.js");
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
    const { files, adapter } = createLogSink();
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      refreshToken: "refresh-token",
      username: "alice",
    });
    // @ts-expect-error — minimal stub
    plugin.app = { vault: { adapter } };
    global.fetch = vi.fn(() => Promise.reject(new Error("offline"))) as unknown as typeof fetch;
    await plugin.onload();
    await plugin.performRefresh();
    await vi.advanceTimersByTimeAsync(2000);
    const written = files[LOG_PATH] ?? "";
    expect(written).toContain("WARN auth refresh failed");
    expect(written).toContain("error=Error: offline");
  });
  it("logs a token refresh the API rejected", async () => {
    const { LOG_PATH } = await import("./log.js");
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
    const { files, adapter } = createLogSink();
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      refreshToken: "refresh-token",
      username: "alice",
    });
    // @ts-expect-error — minimal stub
    plugin.app = { vault: { adapter } };
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: false, status: 401 }),
    ) as unknown as typeof fetch;
    await plugin.onload();
    await plugin.performRefresh();
    await vi.advanceTimersByTimeAsync(2000);
    const written = files[LOG_PATH] ?? "";
    expect(written).toContain("WARN auth refresh rejected");
    expect(written).toContain("status=401");
  });
  it("logs an auth callback that carried no credentials", async () => {
    const { LOG_PATH } = await import("./log.js");
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
    const { files, adapter } = createLogSink();
    const { plugin } = await makePlugin();
    // @ts-expect-error — minimal stub
    plugin.app = { vault: { adapter } };
    await plugin.onload();
    const registerProtocolHandler = plugin.registerObsidianProtocolHandler; // eslint-disable-line @typescript-eslint/unbound-method
    const handler = vi
      .mocked(registerProtocolHandler)
      .mock.calls.find((call) => call[0] === "petroglyph/auth/callback")?.[1];
    await handler?.({ action: "callback", jwt: "jwt-token", username: "alice" });
    await vi.advanceTimersByTimeAsync(2000);
    const written = files[LOG_PATH] ?? "";
    expect(written).toContain("ERROR auth login failed");
    expect(written).toContain("reason=missing auth params");
  });
  it("logs a OneDrive connection the API rejected", async () => {
    const { LOG_PATH } = await import("./log.js");
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
    const { files, adapter } = createLogSink();
    const { plugin } = await makePlugin({ jwt: "jwt-token" });
    // @ts-expect-error — minimal stub
    plugin.app = { vault: { adapter } };
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: false, status: 502 }),
    ) as unknown as typeof fetch;
    await plugin.onload();
    await plugin.handleOneDriveCallback({ code: "code-1", state: "state-1" });
    await vi.advanceTimersByTimeAsync(2000);
    const written = files[LOG_PATH] ?? "";
    expect(written).toContain("ERROR auth onedrive connect failed");
    expect(written).toContain("status=502");
  });
});

describe("version reconciliation", () => {
  const OLD_VERSION = '"{00000000-0000-0000-0000-000000000001},21"';
  const NEW_VERSION = '"{00000000-0000-0000-0000-000000000001},22"';
  const NOTE_PATH = "handwritten/note.pdf";
  const OLD_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  const NEW_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x32]);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", makeWindowStub());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function recordedVersion(eTag: string, path: string = NOTE_PATH): RecordedFeedVersion {
    return { eTag, path };
  }

  function attachVault(plugin: PetroglyphPlugin, vault: VaultStub): void {
    Object.assign(plugin.app, { vault });
  }

  function requestUrl(input: RequestInfo | URL): string {
    if (typeof input === "string") return input;
    return input instanceof URL ? input.toString() : input.url;
  }

  /** Answers `/files` with one page, and every other URL with PDF bytes. */
  function feedThenBytes(options: {
    files: FeedEntry[];
    bytes: Uint8Array;
    downloads: string[];
  }): typeof fetch {
    return (input) => {
      const url = requestUrl(input);
      if (url.includes("/files")) {
        return Promise.resolve(
          new Response(JSON.stringify({ files: options.files, nextToken: null })),
        );
      }
      options.downloads.push(url);
      return Promise.resolve(new Response(new Uint8Array(options.bytes)));
    };
  }

  it("skips an item whose version and recorded path the vault already holds", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: { "profile-1": { "item-1": recordedVersion(OLD_VERSION) } },
    });
    const vault = makeVaultStub();
    attachVault(plugin, vault);
    const downloads: string[] = [];
    global.fetch = feedThenBytes({
      files: [makeFeedEntry({ eTag: OLD_VERSION })],
      bytes: OLD_BYTES,
      downloads,
    });

    await plugin.performSync();

    expect(downloads).toEqual([]);
    expect(vault.adapter.writeBinary).not.toHaveBeenCalled();
    expect(vault.adapter.write).not.toHaveBeenCalled();
    expect(plugin.data.feedEtags?.["profile-1"]).toEqual({
      "item-1": recordedVersion(OLD_VERSION),
    });
  });

  it("writes an item the vault holds no version for, and records its version and path", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
    });
    const vault = makeVaultStub();
    attachVault(plugin, vault);
    const downloads: string[] = [];
    global.fetch = feedThenBytes({
      files: [makeFeedEntry({ eTag: NEW_VERSION })],
      bytes: NEW_BYTES,
      downloads,
    });

    await plugin.performSync();

    expect(downloads).toEqual(["https://s3.example.com/file.pdf"]);
    expect(vault.adapter.writeBinary).toHaveBeenCalledWith(NOTE_PATH, NEW_BYTES);
    expect(plugin.data.feedEtags?.["profile-1"]).toEqual({
      "item-1": recordedVersion(NEW_VERSION),
    });
  });

  it("rewrites the vault file when the version changed and the bytes differ", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: { "profile-1": { "item-1": recordedVersion(OLD_VERSION) } },
    });
    const vault = makeVaultStub();
    vault.adapter.readBinary.mockResolvedValue(OLD_BYTES.buffer);
    attachVault(plugin, vault);
    const downloads: string[] = [];
    global.fetch = feedThenBytes({
      files: [makeFeedEntry({ eTag: NEW_VERSION })],
      bytes: NEW_BYTES,
      downloads,
    });

    await plugin.performSync();

    expect(vault.adapter.writeBinary).toHaveBeenCalledWith(NOTE_PATH, NEW_BYTES);
    expect(plugin.data.feedEtags?.["profile-1"]).toEqual({
      "item-1": recordedVersion(NEW_VERSION),
    });
  });

  it("does not rewrite when a changed version carries the same bytes, but records the version and path", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: { "profile-1": { "item-1": recordedVersion(OLD_VERSION) } },
    });
    const vault = makeVaultStub();
    vault.adapter.readBinary.mockResolvedValue(NEW_BYTES.buffer);
    attachVault(plugin, vault);
    const downloads: string[] = [];
    global.fetch = feedThenBytes({
      files: [makeFeedEntry({ eTag: NEW_VERSION })],
      bytes: NEW_BYTES,
      downloads,
    });

    await plugin.performSync();

    expect(downloads).toHaveLength(1);
    expect(vault.adapter.writeBinary).not.toHaveBeenCalled();
    expect(plugin.data.feedEtags?.["profile-1"]).toEqual({
      "item-1": recordedVersion(NEW_VERSION),
    });
  });

  it("downloads and byte-compares when the feed carries no version", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: { "profile-1": { "item-1": recordedVersion(OLD_VERSION) } },
    });
    const vault = makeVaultStub();
    vault.adapter.readBinary.mockResolvedValue(OLD_BYTES.buffer);
    attachVault(plugin, vault);
    const downloads: string[] = [];
    global.fetch = feedThenBytes({
      files: [makeFeedEntry({})],
      bytes: OLD_BYTES,
      downloads,
    });

    await plugin.performSync();

    expect(downloads).toHaveLength(1);
    expect(vault.adapter.writeBinary).not.toHaveBeenCalled();
  });

  it("downloads and writes when the recorded path differs from the path the entry resolves to", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: {
        "profile-1": {
          "item-1": recordedVersion(OLD_VERSION, "handwritten/old/note.pdf"),
        },
      },
    });
    const vault = makeVaultStub();
    attachVault(plugin, vault);
    const downloads: string[] = [];
    global.fetch = feedThenBytes({
      files: [makeFeedEntry({ eTag: OLD_VERSION })],
      bytes: NEW_BYTES,
      downloads,
    });

    await plugin.performSync();

    expect(downloads).toHaveLength(1);
    expect(vault.adapter.writeBinary).toHaveBeenCalledWith(NOTE_PATH, NEW_BYTES);
    expect(plugin.data.feedEtags?.["profile-1"]).toEqual({
      "item-1": recordedVersion(OLD_VERSION),
    });
  });

  it("downloads and writes when the recorded path matches but the vault file is absent", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: { "profile-1": { "item-1": recordedVersion(OLD_VERSION) } },
    });
    const vault = makeVaultStub();
    vault.adapter.exists.mockResolvedValueOnce(false);
    attachVault(plugin, vault);
    const downloads: string[] = [];
    global.fetch = feedThenBytes({
      files: [makeFeedEntry({ eTag: OLD_VERSION })],
      bytes: NEW_BYTES,
      downloads,
    });

    await plugin.performSync();

    expect(downloads).toHaveLength(1);
    expect(vault.adapter.writeBinary).toHaveBeenCalledWith(NOTE_PATH, NEW_BYTES);
    expect(plugin.data.feedEtags?.["profile-1"]).toEqual({
      "item-1": recordedVersion(OLD_VERSION),
    });
  });

  it("downloads and writes when the saved version entry is a legacy bare eTag", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: { "profile-1": { "item-1": OLD_VERSION } },
    });
    expect(plugin.data.feedEtags?.["profile-1"]).toBeUndefined();
    const vault = makeVaultStub();
    attachVault(plugin, vault);
    const downloads: string[] = [];
    global.fetch = feedThenBytes({
      files: [makeFeedEntry({ eTag: OLD_VERSION })],
      bytes: NEW_BYTES,
      downloads,
    });

    await plugin.performSync();

    expect(downloads).toHaveLength(1);
    expect(vault.adapter.writeBinary).toHaveBeenCalledWith(NOTE_PATH, NEW_BYTES);
    expect(plugin.data.feedEtags?.["profile-1"]).toEqual({
      "item-1": recordedVersion(OLD_VERSION),
    });
  });

  it("keeps valid version entries and drops malformed ones when loading saved state", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: {
        "profile-1": {
          "item-legacy": OLD_VERSION,
          "item-corrupt": { eTag: OLD_VERSION },
          "item-valid": recordedVersion(OLD_VERSION),
        },
      },
    });

    expect(plugin.data.feedEtags?.["profile-1"]).toEqual({
      "item-valid": recordedVersion(OLD_VERSION),
    });
  });

  it("downloads and writes when the recorded version entry is corrupt", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: { "profile-1": { "item-1": { eTag: OLD_VERSION } } },
    });
    const vault = makeVaultStub();
    attachVault(plugin, vault);
    const downloads: string[] = [];
    global.fetch = feedThenBytes({
      files: [makeFeedEntry({ eTag: OLD_VERSION })],
      bytes: NEW_BYTES,
      downloads,
    });

    await plugin.performSync();

    expect(downloads).toHaveLength(1);
    expect(vault.adapter.writeBinary).toHaveBeenCalledWith(NOTE_PATH, NEW_BYTES);
  });

  it("rewrites a re-uploaded item on a drain that starts again at the head", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: { "profile-1": { "item-a": recordedVersion(OLD_VERSION) } },
    });
    const vault = makeVaultStub();
    vault.adapter.readBinary.mockResolvedValue(OLD_BYTES.buffer);
    attachVault(plugin, vault);
    let version = OLD_VERSION;
    global.fetch = (input) => {
      const url = requestUrl(input);
      if (url.includes("/files")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              files: [makeFeedEntry({ itemId: "item-a", eTag: version })],
              nextToken: null,
            }),
          ),
        );
      }
      return Promise.resolve(new Response(new Uint8Array(NEW_BYTES)));
    };

    // First drain: the vault already holds item-a's version, so nothing is read.
    await plugin.performSync();
    expect(vault.adapter.writeBinary).not.toHaveBeenCalled();

    // Re-upload: same itemId, new version. The completed head drain stored no
    // cursor, so the next drain starts at the head and is served the item again.
    version = NEW_VERSION;
    await plugin.performSync();

    expect(vault.adapter.writeBinary).toHaveBeenCalledWith(NOTE_PATH, NEW_BYTES);
    expect(plugin.data.feedEtags?.["profile-1"]).toEqual({
      "item-a": recordedVersion(NEW_VERSION),
    });
  });

  it("keeps only the versions the completed drain was served", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: {
        "profile-1": {
          "item-1": recordedVersion(OLD_VERSION),
          "item-gone": recordedVersion(OLD_VERSION),
        },
      },
    });
    const vault = makeVaultStub();
    attachVault(plugin, vault);
    const downloads: string[] = [];
    global.fetch = feedThenBytes({
      files: [makeFeedEntry({ eTag: OLD_VERSION })],
      bytes: OLD_BYTES,
      downloads,
    });

    await plugin.performSync();

    expect(plugin.data.feedEtags?.["profile-1"]).toEqual({
      "item-1": recordedVersion(OLD_VERSION),
    });
  });

  it("keeps previously recorded versions when a head page fails part-way", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: {
        "profile-1": {
          "item-1": recordedVersion(OLD_VERSION),
          "item-later": recordedVersion(OLD_VERSION, "handwritten/later.pdf"),
        },
      },
    });
    const vault = makeVaultStub();
    attachVault(plugin, vault);
    global.fetch = (input) => {
      const url = requestUrl(input);
      if (url.includes("/files")) {
        const afterCursor = new URL(url).searchParams.get("nextToken");
        if (afterCursor === null) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                files: [makeFeedEntry({ itemId: "item-1", eTag: OLD_VERSION })],
                nextToken: "seq-2",
              }),
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              files: [makeFeedEntry({ itemId: "item-2", name: "fail.pdf", eTag: NEW_VERSION })],
              nextToken: null,
            }),
          ),
        );
      }
      return Promise.resolve(new Response("failed", { status: 500 }));
    };

    await plugin.performSync();

    expect(plugin.data.feedEtags?.["profile-1"]).toEqual({
      "item-1": recordedVersion(OLD_VERSION),
      "item-later": recordedVersion(OLD_VERSION, "handwritten/later.pdf"),
    });
  });

  it("forgets the recorded versions on Reset Plugin State, so the next drain compares bytes again", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedEtags: { "profile-1": { "item-1": recordedVersion(OLD_VERSION) } },
    });
    await plugin.resetPluginState();

    expect(plugin.data.feedEtags?.["profile-1"]).toBeUndefined();

    const vault = makeVaultStub();
    vault.adapter.readBinary.mockResolvedValue(OLD_BYTES.buffer);
    attachVault(plugin, vault);
    const downloads: string[] = [];
    global.fetch = feedThenBytes({
      files: [makeFeedEntry({ eTag: OLD_VERSION })],
      bytes: OLD_BYTES,
      downloads,
    });

    await plugin.performSync();

    expect(downloads).toHaveLength(1);
    expect(vault.adapter.writeBinary).not.toHaveBeenCalled();
  });

  it("forgets the active profile's cursor and versions on Reset Plugin State", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "p2",
      profileDestinations: { p2: "handwritten" },
      feedCursors: { p1: "after-item-1", p2: "after-item-1" },
      feedEtags: {
        p1: { "item-1": recordedVersion(OLD_VERSION) },
        p2: { "item-1": recordedVersion(OLD_VERSION) },
      },
    });

    await plugin.resetPluginState();

    expect(plugin.data.feedCursors?.["p2"]).toBeUndefined();
    expect(plugin.data.feedEtags?.["p2"]).toBeUndefined();
    expect(plugin.data.feedEtags?.["p1"]).toEqual({
      "item-1": recordedVersion(OLD_VERSION),
    });
  });

  it("clears every profile's cursor and recorded versions on Full Reset", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "profile-1",
      profileDestinations: { "profile-1": "handwritten" },
      feedCursors: { "profile-1": "cursor-1", "profile-2": "cursor-2" },
      feedEtags: {
        "profile-1": { "item-1": recordedVersion(OLD_VERSION) },
        "profile-2": { "item-2": recordedVersion(OLD_VERSION) },
      },
    });
    global.fetch = vi
      .fn()
      .mockResolvedValue(statusResponse(200, { resetToken: true })) as unknown as typeof fetch;

    await plugin.fullReset();

    expect(plugin.data.feedCursors).toEqual({});
    expect(plugin.data.feedEtags).toEqual({});
  });

  it("re-compares bytes for a non-default profile on the drain after Reset Plugin State", async () => {
    const { plugin } = await makePlugin({
      jwt: "jwt-token",
      oneDriveConnected: true,
      activeProfileId: "p2",
      profileDestinations: { p2: "handwritten" },
      feedEtags: { p2: { "item-1": recordedVersion(OLD_VERSION) } },
    });
    await plugin.resetPluginState();

    const vault = makeVaultStub();
    vault.adapter.readBinary.mockResolvedValue(OLD_BYTES.buffer);
    attachVault(plugin, vault);
    const downloads: string[] = [];
    global.fetch = feedThenBytes({
      files: [makeFeedEntry({ eTag: OLD_VERSION })],
      bytes: OLD_BYTES,
      downloads,
    });

    await plugin.performSync();

    expect(downloads).toHaveLength(1);
    expect(vault.adapter.writeBinary).not.toHaveBeenCalled();
    expect(plugin.data.feedEtags?.["p2"]?.["item-1"]).toEqual(recordedVersion(OLD_VERSION));
  });
});
