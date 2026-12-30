import { Notice, Plugin } from "obsidian";
import { z } from "zod";
import { eTagSchema, parseFilesFeed, resolveVaultRoot, vaultPathsFor } from "./feed.js";
import type { FeedEntry } from "./feed.js";
import {
  LOG_PATH,
  PluginLog,
  appLogSink,
  appVaultAdapter,
  describeError,
  logAbsolutePath,
  revealInOs,
} from "./log.js";
import { PetroglyphSettingTab } from "./settings.js";
import { parseProfileDestinations, parseStoredProfiles } from "./types.js";
import type { FeedVersionMap, FeedVersions, PluginData, SyncProfile } from "./types.js";
import { NO_PROFILES_NOTICE } from "./types.js";
import { hasStringProp, isRecord } from "./validate.js";

const DEFAULT_DATA: PluginData = {
  apiBaseUrl: "https://api.petroglyph.page",
  syncIntervalMinutes: 5,
  feedCursors: {},
  feedEtags: {},
};

const REFRESH_BUFFER_MS = 5 * 60 * 1000;
const LOG_FLUSH_INTERVAL_MS = 2000;

const jwtPayloadSchema = z.object({
  exp: z.number(),
});

/** Why a feed drain stopped early. */
export type FeedDrainFailure =
  | "rejected"
  | "invalid"
  | "network"
  | "stalled"
  | "destination"
  | "deleted"
  | "disabled"
  | "files";

/** Failures whose notice does not depend on how many files failed. */
type FeedFailure = Exclude<FeedDrainFailure, "files">;

/** Outcome of draining a profile's files feed: how many files synced, and how many failed. */
export type FeedDrain = { synced: number; failed: number } & (
  | { ok: true }
  | { ok: false; reason: FeedDrainFailure }
);

/**
 * What POST /profiles/:id/sync-trigger means for the sync. "failed" is a request the
 * plugin could not complete or could not read; the drain still runs because the
 * server may have walked OneDrive anyway. "refused" carries the server's own
 * message and stops the sync. "stop" means the request was never made.
 */
type TriggerOutcome =
  | { kind: "continue" }
  | { kind: "failed" }
  | { kind: "stop" }
  | { kind: "refused"; message: string };

/**
 * Pages one drain may request before giving up. A feed whose cursor stops
 * advancing would otherwise hang the plugin forever, every poll interval.
 */
export const MAX_FEED_PAGES = 200;

/**
 * How long one manual-sync recheck waits before it reads the feed again. The
 * server answers the trigger at once and walks OneDrive in the background, so
 * the waiting is the plugin's job.
 */
export const SYNC_RECHECK_DELAY_MS = 2500;

/**
 * How many rechecks a manual sync makes after a first drain that staged nothing.
 * Together with `SYNC_RECHECK_DELAY_MS` this is about 5s of waiting; the target
 * wait is 10s, so raising one number must lower the other. Nothing enforces that
 * target: a slow drain pushes the whole wait past it.
 */
export const SYNC_RECHECK_ATTEMPTS = 2;

/** Shown when a profile-scoped route answers `410`: stop, never prune. */
const PROFILE_DELETED_NOTICE = "Sync stopped: this profile was deleted";

/** Shown when a profile-scoped route answers `409 profile_inactive`. */
const PROFILE_DISABLED_NOTICE = "Sync stopped: this profile is disabled";

/** Shown when the trigger was accepted but no file arrived before the cap. */
const SYNC_REQUESTED_NOTICE = "Sync requested - new files will arrive on the next poll";

/** Shown instead when the trigger failed, so the claim of a request stays true. */
const SYNC_REQUEST_FAILED_NOTICE = "Sync request failed - new files will arrive on the next poll";

/** The structured error envelope from `docs/api-conventions.md`. */
const errorEnvelopeSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

/**
 * The flat error the hand-written routes answer with — `{ "error": "Profile not
 * found" }` — and the shape the shared JWT middleware sends on 401, where the
 * only member is the bare code `"UNAUTHORIZED"`.
 */
const flatErrorSchema = z.object({ error: z.string() });

/** A `SCREAMING_SNAKE` token is an error code, not prose a user can act on. */
const screamingSnakeCode = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

/** The readable form of each code the API sends in place of a message. */
const ERROR_CODE_MESSAGES: { [code: string]: string } = {
  UNAUTHORIZED: "session expired; sign in again",
};

/**
 * The message a non-ok response body carries, or null when it carries none a
 * user can read. Both documented shapes are accepted: the structured
 * `{ error: { code, message } }` envelope, and the flat `{ error: "..." }` the
 * profile routes and the JWT middleware answer with. A flat message that is a
 * code is translated when it is known and dropped when it is not, so a code is
 * never shown raw and a real sentence is never swallowed.
 */
export function readErrorMessage(body: unknown): string | null {
  const structured = errorEnvelopeSchema.safeParse(body);
  if (structured.success) {
    const message = structured.data.error.message.trim();
    return message === "" ? null : message;
  }
  const flat = flatErrorSchema.safeParse(body);
  if (!flat.success) return null;
  const text = flat.data.error.trim();
  if (text === "") return null;
  if (!screamingSnakeCode.test(text)) return text;
  return ERROR_CODE_MESSAGES[text] ?? null;
}

const createdProfileSchema = z.object({ profileId: z.string().min(1) });

/** The profile id a create answered with, or undefined when the body carries none. */
function readProfileId(body: unknown): string | undefined {
  const parsed = createdProfileSchema.safeParse(body);
  return parsed.success ? parsed.data.profileId : undefined;
}

/** The notice a failed drain shows when the user asked for it explicitly. */
const FEED_FAILURE_NOTICES: { [reason in FeedFailure]: string } = {
  rejected: "Sync failed: error fetching files",
  invalid: "Sync failed: invalid files list",
  network: "Sync failed: network or server error",
  stalled: "Sync failed: files feed did not finish",
  destination: "Sync failed: destination is missing or outside the vault",
  deleted: PROFILE_DELETED_NOTICE,
  disabled: PROFILE_DISABLED_NOTICE,
};

/** The notice shown when some files failed to download or write. */
function fileFailureNotice(synced: number, failed: number): string {
  const attempted = synced + failed;
  if (synced === 0) return `Sync failed: ${failed} of ${attempted} files failed`;
  return `Sync complete: ${synced} ${synced === 1 ? "file" : "files"}, ${failed} failed`;
}

/** The notice shown when a drain staged files and none of them failed. */
function syncCompleteNotice(synced: number): string {
  return `Sync complete: ${synced} ${synced === 1 ? "file" : "files"}`;
}

/**
 * Resolves `true` once `ms` has passed, or `false` as soon as `signal` aborts.
 * An aborted wait clears its timer, so nothing keeps running after the plugin
 * unloads.
 */
function waitForDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timeoutId = 0;
    const onAbort = (): void => {
      window.clearTimeout(timeoutId);
      resolve(false);
    };
    timeoutId = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * True when `onunload()` aborted the manual sync that owns `controller`. A call
 * keeps the check fresh: reading the flag inline would let the compiler hold the
 * earlier answer across an await.
 */
function syncAborted(controller: AbortController): boolean {
  return controller.signal.aborted;
}

/** The companion note body written beside a synced PDF. */
function companionNote(entry: FeedEntry): string {
  return [
    "---",
    "source: onedrive",
    `synced_at: ${new Date().toISOString()}`,
    `created_at: ${entry.createdAt}`,
    "tags:",
    "  - handwritten",
    "---",
    "",
  ].join("\n");
}

/**
 * Records the version and vault path the vault now holds. An entry that carried
 * no version records nothing, so that item is compared by its bytes on the next
 * drain — an absent version must never be read back as "unchanged".
 */
function recordVersion(
  seen: FeedVersionMap,
  itemId: string,
  eTag: string | undefined,
  path: string,
): void {
  if (eTag !== undefined) seen[itemId] = { eTag, path };
}

const recordedFeedVersionSchema = z.object({
  eTag: eTagSchema,
  path: z.string().min(1),
});

const unknownRecordSchema = z.record(z.string(), z.unknown());

/**
 * The saved `{profileId: {itemId: {eTag, path}}}` map. The state is local and
 * hand-editable, so each entry is validated with zod and a malformed entry is
 * dropped instead of breaking the whole map.
 */
function parseFeedEtags(raw: unknown): FeedVersions {
  const profiles = unknownRecordSchema.safeParse(raw);
  if (!profiles.success) return {};
  const versions: FeedVersions = {};
  for (const [profileId, rawItems] of Object.entries(profiles.data)) {
    const items = unknownRecordSchema.safeParse(rawItems);
    if (!items.success) continue;
    const byItem: FeedVersionMap = {};
    for (const [itemId, rawVersion] of Object.entries(items.data)) {
      const version = recordedFeedVersionSchema.safeParse(rawVersion);
      if (version.success) byItem[itemId] = version.data;
    }
    if (Object.keys(byItem).length > 0) versions[profileId] = byItem;
  }
  return versions;
}

function decodeJwtExpiry(jwt: string): number {
  const parts = jwt.split(".");
  if (parts.length !== 3) {
    throw new TypeError(`Expected a JWT with three parts but found ${parts.length}.`);
  }
  const payloadBase64 = (parts[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
  const payload = jwtPayloadSchema.parse(JSON.parse(atob(payloadBase64)));
  return payload.exp;
}

export type PluginEventType = "state-changed";

export type PluginEventHandler = () => void;

export class PetroglyphPlugin extends Plugin {
  private readonly _listeners: Map<PluginEventType, Set<PluginEventHandler>> = new Map();

  on(event: PluginEventType, handler: PluginEventHandler): void {
    if (!this._listeners.has(event)) {
      this._listeners.set(event, new Set());
    }
    this._listeners.get(event)?.add(handler);
  }

  off(event: PluginEventType, handler: PluginEventHandler): void {
    this._listeners.get(event)?.delete(handler);
  }

  private emit(event: PluginEventType): void {
    // Snapshot the subscribers: a handler may subscribe or unsubscribe while it
    // runs, and iterating the live set would visit the newly added handler
    // inside the same emission — an unbounded re-entrant render loop.
    for (const handler of [...(this._listeners.get(event) ?? [])]) {
      handler();
    }
  }
  /**
   * True once the profile list has been fetched and is empty. `undefined` means
   * it has not been loaded yet, so an unknown list never blocks a sync.
   */
  private loadedNoProfiles(): boolean {
    return this._data.profiles !== undefined && this._data.profiles.length === 0;
  }

  /**
   * Manually sync the vault: POST /profiles/:id/sync-trigger, then drain GET /profiles/:id/files
   * from the stored cursor and report the outcome. The trigger only enqueues one
   * OneDrive walk, so a document saved a moment ago is usually not in the feed
   * yet: when the first drain staged nothing, the feed is drained again a couple
   * of times before the user is told to wait for the next poll. A drain that
   * failed is reported as a failure and not retried here — its cursor did not
   * advance, so the next poll retries those files. A caller that arrives while
   * one of these syncs is still running is ignored.
   */
  async syncNow(): Promise<void> {
    if (this._data.jwt === undefined || !this._data.oneDriveConnected) {
      new Notice("Not connected. Cannot sync.");
      return;
    }
    if (this.loadedNoProfiles() || this._data.activeProfileId === undefined) {
      new Notice(NO_PROFILES_NOTICE);
      return;
    }
    // One manual sync at a time. The settings button has no debounce, so a
    // double click is the normal case, and the second click is ignored rather
    // than cancelling the sync the first click started. The slot is taken before
    // the first await, so two clicks in one tick cannot both pass the guard.
    if (this._syncAbort !== null) return;
    const controller = new AbortController();
    this._syncAbort = controller;

    let notice: string | null;
    try {
      notice = await this.runManualSync(controller);
      if (notice === null) return;
      await this._log.flush();
      // The single report gate. A drain already in flight still finishes its
      // writes when the plugin unloads, and the flush above takes a moment, but
      // no notice is shown once `onunload()` has aborted this sync.
      if (syncAborted(controller)) return;
      new Notice(notice);
    } finally {
      // The slot is held until the report is done, so `onunload()` can abort the
      // controller at any point — and an unexpected rejection must not keep the
      // slot either, or the button stays dead for the rest of the session.
      this.endSync(controller);
    }
  }

  /**
   * Runs one manual sync and returns the single notice it earned, or null when
   * it has nothing to report. Reporting is the caller's job, so an aborted sync
   * can drop the notice for every path — the first drain, the rechecks, and a
   * recheck that finished its writes.
   */
  private async runManualSync(controller: AbortController): Promise<string | null> {
    const trigger = await this.triggerSyncWalk();
    if (syncAborted(controller)) {
      // `onunload()` ran while the trigger was in flight: drain nothing.
      return null;
    }
    if (trigger.kind === "refused") return trigger.message;
    if (trigger.kind === "stop") return null;

    const profileId = this.resolveProfileId();
    if (profileId === undefined) return null;
    let drain: FeedDrain = await this.drainFilesFeed(profileId);
    if (syncAborted(controller)) return null;
    if (drain.ok && drain.synced === 0) {
      const rechecked = await this.recheckFilesFeed(profileId, drain, controller.signal);
      if (rechecked === null) return null;
      drain = rechecked;
    }
    return this.describeDrain(drain, trigger.kind === "failed");
  }

  /** Releases the manual-sync slot, unless `onunload()` already cleared it. */
  private endSync(controller: AbortController): void {
    if (this._syncAbort === controller) this._syncAbort = null;
  }

  /**
   * The one notice a drain earns. `triggerFailed` only rewords the empty case:
   * claiming the sync was requested would be false when the request failed.
   */
  private describeDrain(drain: FeedDrain, triggerFailed: boolean): string {
    if (!drain.ok) {
      return drain.reason === "files"
        ? fileFailureNotice(drain.synced, drain.failed)
        : FEED_FAILURE_NOTICES[drain.reason];
    }
    if (drain.synced > 0) return syncCompleteNotice(drain.synced);
    return triggerFailed ? SYNC_REQUEST_FAILED_NOTICE : SYNC_REQUESTED_NOTICE;
  }

  /**
   * POST /profiles/:id/sync-trigger asks the server to enqueue one OneDrive walk.
   * The trigger is only a bell: "failed" means the request was not completed or
   * not understood, and the feed is still worth draining. "refused" carries the
   * server's own message and stops the sync; "stop" means it was not attempted.
   */
  private async triggerSyncWalk(): Promise<TriggerOutcome> {
    const jwt = this._data.jwt;
    if (jwt === undefined) return { kind: "stop" };

    // Connect authorises only; a user may have authorised OneDrive and created
    // no profile yet. There is no route to ask, so do not invent one.
    const profileId = this.resolveProfileId();
    if (profileId === undefined) return { kind: "stop" };

    const url = `${this._data.apiBaseUrl}/profiles/${profileId}/sync-trigger`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${jwt}` },
      });
    } catch (error) {
      this._log.warn("trigger", "request failed", { url, error: describeError(error) });
      return { kind: "failed" };
    }

    this._log.info("trigger", "requested", { url, status: response.status });
    if (response.status === 202) return { kind: "continue" };
    if (response.status === 401) {
      // Keyed on the status: the shared JWT middleware still answers a flat
      // `{ "error": "UNAUTHORIZED" }` with no `code` to branch on.
      return { kind: "refused", message: "Not connected. Cannot sync." };
    }
    if (response.status === 410) {
      // A deleted profile has no route that still works: stop, never walk again.
      return { kind: "refused", message: PROFILE_DELETED_NOTICE };
    }
    if (response.status === 409) {
      const refusal = await this.readTriggerRefusal(response);
      if (refusal !== null) return { kind: "refused", message: refusal };
    }
    return { kind: "failed" };
  }

  /** The structured error body of a response, or null when it carries none. */
  private async readErrorEnvelope(
    response: Response,
  ): Promise<{ code: string; message: string } | null> {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return null;
    }
    const parsed = errorEnvelopeSchema.safeParse(body);
    return parsed.success ? parsed.data.error : null;
  }

  /**
   * The server's own message for a 409 the user must act on, or null for any
   * other answer. `no_connection`, `reconnect_required` and `profile_inactive`
   * stop the sync; a bare `conflict` still leaves the feed worth draining.
   */
  private async readTriggerRefusal(response: Response): Promise<string | null> {
    const refusal = await this.readErrorEnvelope(response);
    if (refusal === null) return null;
    return refusal.code === "no_connection" ||
      refusal.code === "reconnect_required" ||
      refusal.code === "profile_inactive"
      ? refusal.message
      : null;
  }

  /**
   * Re-drains the feed while a manual sync waits for the OneDrive walk to land.
   * Stops as soon as a re-drain stages a file or fails; null means the wait was
   * aborted by `onunload()`, so nothing more may be written or reported.
   */
  private async recheckFilesFeed(
    profileId: string,
    firstDrain: FeedDrain,
    signal: AbortSignal,
  ): Promise<FeedDrain | null> {
    let drain = firstDrain;
    for (let attempt = 0; attempt < SYNC_RECHECK_ATTEMPTS; attempt += 1) {
      if (!(await waitForDelay(SYNC_RECHECK_DELAY_MS, signal))) return null;
      drain = await this.drainFilesFeed(profileId);
      if (!drain.ok || drain.synced > 0) return drain;
    }
    return drain;
  }

  /**
   * The profile whose feed cursor and files feed paging are used, or undefined
   * when no profile is selected. Selection is local to this device. Profile ids
   * are UUIDs, so there is no id this could fall back to: a made-up one would be
   * requested as a real profile and answer 404 forever. An empty id is as absent
   * as a missing one, so a stored "" can never pin the drain to a profile that
   * does not exist.
   */
  private resolveProfileId(): string | undefined {
    return this._data.activeProfileId || undefined;
  }

  /** The loaded profile a feed is scoped to, if its data has been fetched yet. */
  private profileFor(profileId: string): SyncProfile | undefined {
    return this._data.profiles?.find((profile) => profile.profileId === profileId);
  }

  /**
   * Pages GET /profiles/:id/files from the profile's stored cursor until the feed is
   * exhausted, writing each entry into the vault. A page whose files failed
   * does not advance the cursor, so the next poll retries those files. A cursor
   * the feed rejects (400) is stale: it is dropped from the next request and
   * cleared once a live answer proves the profile is not deleted, so a bad
   * cursor can never wedge syncing and a `410` still leaves the stored cursor
   * exactly where it was.
   */
  private async drainFilesFeed(profileId: string): Promise<FeedDrain> {
    const jwt = this._data.jwt;
    if (jwt === undefined) return { ok: false, reason: "rejected", synced: 0, failed: 0 };

    // The destination comes from the plugin's destination map, which no profile
    // list read rewrites; a cached profile's mirror may be stale or absent. A
    // profile with no stored destination stops the drain before the first write
    // rather than falling back to the legacy `handwritten` root.
    const destinationVaultPath = this.destinationFor(profileId);
    if (destinationVaultPath === undefined || destinationVaultPath.trim() === "") {
      this._log.error("feed", "destination missing", { profileId });
      return { ok: false, reason: "destination", synced: 0, failed: 0 };
    }
    const destination = resolveVaultRoot(destinationVaultPath);
    if (!destination.ok) {
      this._log.error("feed", "destination rejected", {
        profileId,
        path: destinationVaultPath,
      });
      return { ok: false, reason: "destination", synced: 0, failed: 0 };
    }

    const headers = { Authorization: `Bearer ${jwt}` };
    let cursor = this._data.feedCursors?.[profileId];
    // A drain that starts at the head re-reads every item the profile holds, so
    // what it sees is the whole served set: pruning the recorded versions to it
    // bounds the map and drops items that were deleted. A drain resumed mid-feed
    // only adds what it sees and keeps the rest.
    let startedAtHead = cursor === undefined;
    const recordedEtags = this.feedEtagsFor(profileId);
    const seenEtags: FeedVersionMap = {};
    let retriedRejectedCursor = false;
    // A rejected cursor is dropped from the request at once but written out of
    // the stored state only after a live answer: a `410` must not clear it.
    let rejectedCursorPendingClear = false;
    let synced = 0;
    let failed = 0;

    /**
     * Saves this drain's progress: the versions it confirmed and, when it has
     * one, its cursor. Only a completed head drain may prune the map to what it
     * saw; a page that failed or an unfinished head walk keeps the previous map.
     */
    const saveProgress = async (nextCursor: string | undefined, prune: boolean): Promise<void> => {
      const etags = prune ? seenEtags : { ...recordedEtags, ...seenEtags };
      await this.saveFeedState(profileId, {
        ...(nextCursor === undefined ? {} : { cursor: nextCursor }),
        etags,
      });
    };

    for (let page = 0; ; page += 1) {
      if (page >= MAX_FEED_PAGES) return { ok: false, reason: "stalled", synced, failed };

      const url = new URL(`${this._data.apiBaseUrl}/profiles/${profileId}/files`);
      if (cursor !== undefined) url.searchParams.set("after", cursor);

      let response: Response;
      try {
        response = await fetch(url.toString(), { headers });
      } catch (error) {
        this.logFeedFailure("network", describeError(error));
        return { ok: false, reason: "network", synced, failed };
      }
      this.logFeedRequest(url, response.status);

      if (response.status === 400 && !retriedRejectedCursor) {
        retriedRejectedCursor = true;
        rejectedCursorPendingClear = true;
        cursor = undefined;
        // The retry starts at the head, so its seen set is the whole profile.
        startedAtHead = true;
        continue;
      }
      if (response.status === 410) {
        // Stop, never prune: an empty page and a deleted profile must not look
        // the same, or the prune step would empty the vault. The cursor stays
        // where it is, so nothing the plugin wrote is forgotten.
        this.logFeedFailure("deleted", `status ${String(response.status)}`);
        return { ok: false, reason: "deleted", synced, failed };
      }
      if (response.status === 409) {
        const refusal = await this.readErrorEnvelope(response);
        if (refusal?.code === "profile_inactive") {
          // A disabled profile is inactive, not deleted: stop without pruning
          // or clearing the cursor, so enabling it resumes the same position.
          this.logFeedFailure("disabled", refusal.message);
          return { ok: false, reason: "disabled", synced, failed };
        }
      }
      if (rejectedCursorPendingClear) {
        rejectedCursorPendingClear = false;
        await this.saveFeedCursor(profileId, undefined);
      }
      if (!response.ok) {
        this.logFeedFailure("rejected", `status ${String(response.status)}`);
        return { ok: false, reason: "rejected", synced, failed };
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        return { ok: false, reason: "invalid", synced, failed };
      }
      const feed = parseFilesFeed(payload);
      if (feed === null) {
        this.logFeedFailure("invalid");
        return { ok: false, reason: "invalid", synced, failed };
      }
      this.logFeedPage(feed.files.length, feed.nextToken);

      for (const entry of feed.files) {
        const outcome = await this.writeFeedEntry(entry, destination.root, {
          recorded: recordedEtags,
          seen: seenEtags,
        });
        if (outcome === "failed") failed += 1;
        else synced += 1;
      }

      // A page whose files failed must not advance the cursor, but the versions it
      // did confirm are kept, so those files are not downloaded again. The
      // previous map is preserved: a head drain that failed part-way has not
      // reached every item, so it must not drop the ones it never saw.
      if (failed > 0) {
        await saveProgress(cursor, false);
        return { ok: false, reason: "files", synced, failed };
      }

      const nextToken = feed.nextToken;
      await saveProgress(nextToken ?? cursor, startedAtHead && nextToken === null);
      if (nextToken === null) return { ok: true, synced, failed };
      cursor = nextToken;
    }
  }

  /** The versions the vault holds for one profile, or an empty map. */
  private feedEtagsFor(profileId: string): FeedVersionMap {
    return this._data.feedEtags?.[profileId] ?? {};
  }

  /**
   * Stores one profile's feed progress: its itemId cursor and the versions the
   * vault holds. Both live in the same saved data, so Reset Plugin State (local)
   * clears them together — a reset that kept the versions would skip every
   * rewrite the re-enumeration was meant to make. An `undefined` cursor forgets
   * the cursor; an empty version map forgets the versions.
   */
  private async saveFeedState(
    profileId: string,
    state: { cursor?: string; etags: FeedVersionMap },
  ): Promise<void> {
    const cursors: { [key: string]: string } = {};
    for (const [key, value] of Object.entries(this._data.feedCursors ?? {})) {
      if (key !== profileId) cursors[key] = value;
    }
    if (state.cursor !== undefined) cursors[profileId] = state.cursor;

    const etags: FeedVersions = {};
    for (const [key, value] of Object.entries(this._data.feedEtags ?? {})) {
      if (key !== profileId) etags[key] = value;
    }
    if (Object.keys(state.etags).length > 0) etags[profileId] = state.etags;

    this._data = { ...this._data, feedCursors: cursors, feedEtags: etags };
    await this.savePluginData();
  }

  /**
   * Stores one profile's cursor without touching the recorded versions: an
   * undefined cursor forgets it. Used to drop a rejected cursor only once a
   * live answer proves the profile is not deleted.
   */
  private async saveFeedCursor(profileId: string, cursor: string | undefined): Promise<void> {
    const cursors: { [key: string]: string } = {};
    for (const [key, value] of Object.entries(this._data.feedCursors ?? {})) {
      if (key !== profileId) cursors[key] = value;
    }
    if (cursor !== undefined) cursors[profileId] = cursor;
    this._data = { ...this._data, feedCursors: cursors };
    await this.savePluginData();
  }

  /**
   * Writes one staged file into the vault, plus its companion note. An entry is
   * skipped without a download only when the recorded eTag and vault path both
   * match the entry served today and that file still exists; an entry whose
   * bytes already match the vault file is skipped without a write, so neither a
   * repeated poll nor a metadata-only change churns the file. An entry whose
   * path would leave the vault is rejected before anything is downloaded or
   * written, and a failed entry is reported, never thrown: one bad file must not
   * abort the rest of the page.
   */
  private async writeFeedEntry(
    entry: FeedEntry,
    root: string,
    versions: {
      /** The version and path the vault received the last time this item was served. */
      recorded: FeedVersionMap;
      /** The versions this drain has confirmed, saved as the new local state. */
      seen: FeedVersionMap;
    },
  ): Promise<"synced" | "failed"> {
    const mapping = vaultPathsFor(root, entry);
    if (!mapping.ok) {
      this.logVault("rejected: outside the vault", entry.relativePath);
      return "failed";
    }
    const paths = mapping.paths;
    const eTag = entry.eTag;
    const recorded = versions.recorded[entry.itemId];
    try {
      // The version and path say "unchanged"; the bytes still say "rewrite". A
      // matching recorded version and path skips the download only while the
      // vault file still exists — a missing file must be fetched again whatever
      // the version says, and a different vault path must be written too.
      if (
        eTag !== undefined &&
        recorded !== undefined &&
        recorded.eTag === eTag &&
        recorded.path === paths.pdf &&
        (await this.app.vault.adapter.exists(paths.pdf))
      ) {
        this.logVault("skipped unchanged version", paths.pdf);
        recordVersion(versions.seen, entry.itemId, eTag, paths.pdf);
        return "synced";
      }

      const startedAt = Date.now();
      const response = await fetch(entry.s3PresignedUrl);
      this.logDownloadFailure(entry, startedAt, response);
      if (!response.ok) return "failed";
      const bytes = new Uint8Array(await response.arrayBuffer());
      this.logDownloadComplete(entry, startedAt, response.status, bytes.byteLength);

      const folder = paths.pdf.substring(0, paths.pdf.lastIndexOf("/"));
      if (folder !== "" && !(await this.app.vault.adapter.exists(folder))) {
        await this.app.vault.adapter.mkdir(folder);
      }

      if (await this.isCurrentFile(paths.pdf, bytes)) {
        this.logVault("skipped identical", paths.pdf);
        recordVersion(versions.seen, entry.itemId, eTag, paths.pdf);
        return "synced";
      }

      await this.app.vault.adapter.writeBinary(paths.pdf, bytes as unknown as ArrayBuffer);
      this.logVault("wrote", paths.pdf);
      if (paths.markdown !== paths.pdf) {
        await this.app.vault.adapter.write(paths.markdown, companionNote(entry));
      }
      recordVersion(versions.seen, entry.itemId, eTag, paths.pdf);
      return "synced";
    } catch (error) {
      this.logDownloadError(entry, error);
      // File-level errors are ignored; sync continues with the next entry.
      return "failed";
    }
  }

  /** True when the vault already holds exactly these bytes at `path`. */
  private async isCurrentFile(path: string, bytes: Uint8Array): Promise<boolean> {
    try {
      const existing = new Uint8Array(await this.app.vault.adapter.readBinary(path));
      if (existing.byteLength !== bytes.byteLength) return false;
      for (let index = 0; index < bytes.byteLength; index += 1) {
        if (existing[index] !== bytes[index]) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Reset plugin state: forget the feed cursor AND the recorded versions for the
   * selected profile only, so the next sync re-enumerates the feed from the head
   * and rewrites whatever the bytes say changed. Keeping the versions would make
   * the reset skip every rewrite it exists to cause. The profile comes from the
   * same resolver every drain writes under, so a user whose selected profile is
   * not "default" is reset too.
   */
  async resetPluginState(): Promise<void> {
    const profileId = this.resolveProfileId();
    if (profileId === undefined) {
      new Notice("No profile selected. Cannot reset plugin state.");
      return;
    }
    const hasRecordedState =
      this._data.feedCursors?.[profileId] !== undefined ||
      Object.keys(this._data.feedEtags?.[profileId] ?? {}).length > 0;
    if (hasRecordedState) {
      await this.saveFeedState(profileId, { etags: {} });
    }
    new Notice("Plugin state reset: local sync token cleared");
  }

  /**
   * Reset server state for the selected profile: POST /profiles/:id/sync/reset.
   * The server clears only that profile's delta cursor and file records; the
   * plugin's own state is unchanged.
   */
  async resetServerState(): Promise<void> {
    if (this._data.jwt === undefined) {
      new Notice("Not logged in. Cannot reset server state.");
      return;
    }
    const profileId = this.resolveProfileId();
    if (profileId === undefined) {
      new Notice("No profile selected. Cannot reset server state.");
      return;
    }
    try {
      const resp = await fetch(`${this._data.apiBaseUrl}/profiles/${profileId}/sync/reset`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this._data.jwt}` },
      });
      if (!resp.ok) {
        new Notice("Server reset failed");
        return;
      }
      new Notice("Server state reset");
    } catch {
      new Notice("Server reset failed: network error");
    }
  }

  /**
   * Full reset for the selected profile: POST /profiles/:id/sync/reset, then
   * clear that profile's local feed cursor and recorded versions so the next
   * sync starts from the head. Other profiles keep their local state.
   */
  async fullReset(): Promise<void> {
    if (this._data.jwt === undefined) {
      new Notice("Not logged in. Cannot perform full reset.");
      return;
    }
    const profileId = this.resolveProfileId();
    if (profileId === undefined) {
      new Notice("No profile selected. Cannot perform full reset.");
      return;
    }
    try {
      const resp = await fetch(`${this._data.apiBaseUrl}/profiles/${profileId}/sync/reset`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this._data.jwt}` },
      });
      if (!resp.ok) {
        new Notice("Full reset failed");
        return;
      }
      await this.saveFeedState(profileId, { etags: {} });
      new Notice("Full reset complete");
    } catch {
      new Notice("Full reset failed: network error");
    }
  }

  private readonly _log = new PluginLog({ sink: () => appLogSink(this.app) });
  private _data: PluginData = { ...DEFAULT_DATA };
  private _refreshTimeoutId: number | null = null;
  private _syncAbort: AbortController | null = null;
  private _statusPollIntervalId: number | null = null;
  private _syncPollIntervalId: number | null = null;
  private _logFlushIntervalId: number | null = null;
  private readonly _noticedMissingDestination = new Set<string>();
  private readonly _noticedInactiveProfiles = new Set<string>();

  get data(): Readonly<PluginData> {
    return this._data;
  }

  setCredentials(jwt: string, refreshToken: string, username: string): void {
    this._data = { ...this._data, jwt, refreshToken, username };
  }

  clearCredentials(): void {
    if (this._statusPollIntervalId !== null) {
      window.clearInterval(this._statusPollIntervalId);
      this._statusPollIntervalId = null;
    }
    if (this._syncPollIntervalId !== null) {
      window.clearInterval(this._syncPollIntervalId);
      this._syncPollIntervalId = null;
    }
    const {
      jwt: _j,
      refreshToken: _rt,
      username: _u,
      oneDriveConnected: _oc,
      oneDriveStatus: _os,
      ...rest
    } = this._data;
    this._data = { ...rest, oneDriveConnected: false };
  }

  setApiBaseUrl(url: string): void {
    this._data = { ...this._data, apiBaseUrl: url };
  }

  setOneDriveConnected(connected: boolean): void {
    this._data = { ...this._data, oneDriveConnected: connected };
  }

  refreshSettingsUi(): void {
    this.emit("state-changed");
  }

  startStatusPolling(): void {
    if (this._statusPollIntervalId !== null) return;
    this._statusPollIntervalId = window.setInterval(() => {
      void this.pollStatus();
    }, 60_000);
  }

  startSyncPolling(): void {
    if (this._syncPollIntervalId !== null) return;
    const intervalMs = (this._data.syncIntervalMinutes ?? 5) * 60 * 1000;
    this._syncPollIntervalId = window.setInterval(() => {
      void this.performSync();
    }, intervalMs);
  }

  private stopSyncPolling(): void {
    if (this._syncPollIntervalId !== null) {
      window.clearInterval(this._syncPollIntervalId);
      this._syncPollIntervalId = null;
    }
  }

  scheduleRefresh(jwt: string): void {
    if (this._refreshTimeoutId !== null) {
      window.clearTimeout(this._refreshTimeoutId);
      this._refreshTimeoutId = null;
    }
    let exp: number;
    try {
      exp = decodeJwtExpiry(jwt);
    } catch {
      new Notice("Invalid session token: please sign in again.");
      return;
    }
    const delayMs = Math.max(0, exp * 1000 - REFRESH_BUFFER_MS - Date.now());
    this._refreshTimeoutId = window.setTimeout(() => {
      void this.performRefresh();
    }, delayMs);
  }

  async performRefresh(): Promise<void> {
    const { refreshToken, username } = this._data;
    if (refreshToken === undefined || username === undefined) return;
    try {
      const response = await fetch(`${this._data.apiBaseUrl}/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      });
      if (!response.ok) {
        this._log.warn("auth", "refresh rejected", { status: response.status });
        return;
      }
      const body: unknown = await response.json();
      if (!isRecord(body) || !hasStringProp(body, "jwt") || !hasStringProp(body, "refreshToken")) {
        this._log.warn("auth", "refresh response invalid");
        return;
      }
      this.setCredentials(body.jwt, body.refreshToken, username);
      await this.savePluginData();
      this.scheduleRefresh(body.jwt);
    } catch (error) {
      // The next scheduled refresh retries; the log records why this one failed.
      this._log.warn("auth", "refresh failed", { error: describeError(error) });
    }
  }

  async performSync(): Promise<void> {
    if (this._data.jwt === undefined || !this._data.oneDriveConnected) return;
    if (this.loadedNoProfiles()) return;
    const profileId = this.resolveProfileId();
    if (profileId === undefined) return;
    const drain = await this.drainFilesFeed(profileId);
    if (!drain.ok && drain.reason === "deleted") {
      await this.handleDeletedProfile(profileId);
    } else if (!drain.ok && drain.reason === "destination") {
      // A poll must not repeat the notice every interval, and setting a
      // destination clears the flag so a later removal can notify again.
      if (!this._noticedMissingDestination.has(profileId)) {
        this._noticedMissingDestination.add(profileId);
        new Notice(FEED_FAILURE_NOTICES.destination);
      }
    } else if (!drain.ok && drain.reason === "disabled") {
      if (!this._noticedInactiveProfiles.has(profileId)) {
        this._noticedInactiveProfiles.add(profileId);
        new Notice(FEED_FAILURE_NOTICES.disabled);
      }
    } else if (drain.ok) {
      this._noticedMissingDestination.delete(profileId);
      this._noticedInactiveProfiles.delete(profileId);
    }
    await this._log.flush();
  }

  /**
   * A drain answered 410 for the selected profile. Stop polling that profile,
   * reload the server's profile list so a remaining live profile becomes the
   * selected target, and restart polling only when a live profile remains. The
   * deleted profile is cleared before the reload so a failed list request cannot
   * leave the next poll hammering its 410 route.
   */
  private async handleDeletedProfile(profileId: string): Promise<void> {
    this.stopSyncPolling();
    this._noticedMissingDestination.delete(profileId);
    this._noticedInactiveProfiles.delete(profileId);
    if (this._data.activeProfileId === profileId) {
      const data = { ...this._data };
      delete data.activeProfileId;
      this._data = data;
    }
    await this.loadProfiles();
    if (this.resolveProfileId() !== undefined && !this.loadedNoProfiles()) {
      this.startSyncPolling();
      this.refreshSettingsUi();
      return;
    }
    await this.savePluginData();
    this.refreshSettingsUi();
  }

  override async onload(): Promise<void> {
    await this.loadPluginData();
    await this.loadProfiles();

    await this.logStartup();
    this.startLogFlushing();

    this.addSettingTab(new PetroglyphSettingTab(this.app, this));

    // Register manual commands
    if (typeof this.addCommand === "function") {
      this.addCommand({
        id: "petroglyph-sync-now",
        name: "Sync Now",
        callback: () => this.syncNow(),
      });
      this.addCommand({
        id: "petroglyph-reset-plugin-state",
        name: "Reset Plugin State (local)",
        callback: () => this.resetPluginState(),
      });
      this.addCommand({
        id: "petroglyph-reset-server-state",
        name: "Reset Server State (remote)",
        callback: () => this.resetServerState(),
      });
      this.addCommand({
        id: "petroglyph-full-reset",
        name: "Full Reset (remote + local)",
        callback: () => this.fullReset(),
      });
      this.addCommand({
        id: "petroglyph-open-log",
        name: "Open log",
        callback: () => {
          void this.openLog();
        },
      });
      this.addCommand({
        id: "petroglyph-copy-diagnostics",
        name: "Copy diagnostics",
        callback: () => {
          void this.copyDiagnostics();
        },
      });
    }

    this.registerObsidianProtocolHandler("petroglyph/auth/callback", async (params) => {
      const jwt = params["jwt"];
      const refreshToken = params["refreshToken"];
      const username = params["username"];
      if (
        typeof jwt !== "string" ||
        typeof refreshToken !== "string" ||
        typeof username !== "string"
      ) {
        this._log.error("auth", "login failed", { reason: "missing auth params" });
        new Notice("Login failed: missing auth params");
        return;
      }
      this.setCredentials(jwt, refreshToken, username);
      await this.savePluginData();
      this.refreshSettingsUi();
      this.scheduleRefresh(jwt);
      this.startStatusPolling();
      new Notice(`Logged in as @${username}`);
    });

    this.registerObsidianProtocolHandler("petroglyph/oauth/callback", async (params) => {
      const code = params["code"];
      const state = params["state"];
      if (typeof code !== "string" || typeof state !== "string") {
        this._log.error("auth", "onedrive connect failed", { reason: "missing code or state" });
        new Notice("OneDrive connection failed: missing code or state");
        return;
      }
      await this.handleOneDriveCallback({ code, state });
    });

    if (this._data.jwt !== undefined) {
      this.scheduleRefresh(this._data.jwt);
      this.startStatusPolling();
      if (this._data.oneDriveConnected && !this.loadedNoProfiles()) {
        this.startSyncPolling();
      }
    }
  }

  override onunload(): void {
    this._syncAbort?.abort();
    this._syncAbort = null;
    if (this._refreshTimeoutId !== null) {
      window.clearTimeout(this._refreshTimeoutId);
      this._refreshTimeoutId = null;
    }
    if (this._statusPollIntervalId !== null) {
      window.clearInterval(this._statusPollIntervalId);
      this._statusPollIntervalId = null;
    }
    if (this._syncPollIntervalId !== null) {
      window.clearInterval(this._syncPollIntervalId);
      this._syncPollIntervalId = null;
    }
    if (this._logFlushIntervalId !== null) {
      window.clearInterval(this._logFlushIntervalId);
      this._logFlushIntervalId = null;
    }
    void this._log.flush();
  }

  /** Logs the state a fresh session needs to interpret the log file. */
  private async logStartup(): Promise<void> {
    const manifest: unknown = this.manifest;
    this._log.info("startup", "plugin loaded", {
      version:
        isRecord(manifest) && typeof manifest["version"] === "string"
          ? manifest["version"]
          : "unknown",
      apiBaseUrl: this._data.apiBaseUrl,
      activeProfileId: this.resolveProfileId() ?? "none",
      oneDriveStatus: this._data.oneDriveStatus ?? "unknown",
      cursors: Object.keys(this._data.feedCursors ?? {}).length,
    });
    await this._log.flush();
  }

  /** Writes buffered log lines on a timer; the end of a drain also flushes. */
  private startLogFlushing(): void {
    if (this._logFlushIntervalId !== null) return;
    this._logFlushIntervalId = window.setInterval(() => {
      void this._log.flush();
    }, LOG_FLUSH_INTERVAL_MS);
  }

  /** Logs one feed request: its URL, the after seq it carried, and the status. */
  private logFeedRequest(url: URL, status: number): void {
    this._log.info("feed", "requested", {
      url: url.toString(),
      cursor: url.searchParams.get("after") ?? "head",
      status,
    });
  }

  /** Logs what one feed page delivered. */
  private logFeedPage(files: number, nextToken: string | null): void {
    this._log.info("feed", "page", { files, nextToken: nextToken ?? "end" });
  }

  /** Logs why a drain stopped, so the failure is never silent. */
  private logFeedFailure(reason: FeedDrainFailure, error?: string): void {
    this._log.error("feed", "drain stopped", { reason, error });
  }

  /** Logs a download that did not return a success status. */
  private logDownloadFailure(entry: FeedEntry, startedAt: number, response: Response): void {
    if (response.ok) return;
    this._log.error("download", "download failed", {
      itemId: entry.itemId,
      url: entry.s3PresignedUrl,
      status: response.status,
      bytes: 0,
      elapsedMs: Date.now() - startedAt,
    });
  }

  /** Logs a completed download with its byte count and elapsed time. */
  private logDownloadComplete(
    entry: FeedEntry,
    startedAt: number,
    status: number,
    bytes: number,
  ): void {
    this._log.info("download", "downloaded", {
      itemId: entry.itemId,
      url: entry.s3PresignedUrl,
      status,
      bytes,
      elapsedMs: Date.now() - startedAt,
    });
  }

  /** Logs a download that threw, so the error is not swallowed silently. */
  private logDownloadError(entry: FeedEntry, error: unknown): void {
    this._log.error("download", "download threw", {
      itemId: entry.itemId,
      url: entry.s3PresignedUrl,
      error: describeError(error),
    });
  }

  /** Logs what happened to one vault path. */
  private logVault(outcome: string, path: string): void {
    this._log.info("vault", outcome, { path });
  }

  /** Reveals the log file in the OS file manager, so a human can hand it over. */
  async openLog(): Promise<void> {
    await this._log.flush();
    const absolutePath = logAbsolutePath(appVaultAdapter(this.app), LOG_PATH);
    if (absolutePath === undefined || !revealInOs(absolutePath)) {
      new Notice(`Petroglyph log: ${LOG_PATH}`);
    }
  }

  /** Copies the whole log to the clipboard, for pasting into a report. */
  async copyDiagnostics(): Promise<void> {
    await this._log.flush();
    try {
      await navigator.clipboard.writeText(await this._log.contents());
      new Notice("Petroglyph diagnostics copied");
    } catch {
      new Notice(`Could not copy diagnostics. The log is at ${LOG_PATH}.`);
    }
  }

  async loadPluginData(): Promise<void> {
    const raw: unknown = await this.loadData();
    const saved: Partial<PluginData> = {};
    if (isRecord(raw)) {
      if (hasStringProp(raw, "apiBaseUrl")) saved.apiBaseUrl = raw.apiBaseUrl;
      if (hasStringProp(raw, "jwt")) saved.jwt = raw.jwt;
      if (hasStringProp(raw, "refreshToken")) saved.refreshToken = raw.refreshToken;
      if (hasStringProp(raw, "username")) saved.username = raw.username;
      if (typeof raw["oneDriveConnected"] === "boolean") {
        saved.oneDriveConnected = raw["oneDriveConnected"];
      }
      if (typeof raw["syncIntervalMinutes"] === "number") {
        saved.syncIntervalMinutes = raw["syncIntervalMinutes"];
      }
      // `changeTokens` is the pre-/files field name; keep reading it so an
      // upgrade does not lose the cursor and re-download the whole vault.
      const savedCursors = raw["feedCursors"] ?? raw["changeTokens"];
      if (isRecord(savedCursors)) {
        saved.feedCursors = savedCursors as { [key: string]: string };
      }
      if (isRecord(raw["feedEtags"])) {
        saved.feedEtags = parseFeedEtags(raw["feedEtags"]);
      }
      if (hasStringProp(raw, "oneDriveStatus")) {
        saved.oneDriveStatus = raw.oneDriveStatus;
      }
      if (hasStringProp(raw, "activeProfileId")) {
        saved.activeProfileId = raw.activeProfileId;
      }
      // The destination a profile syncs into is plugin state, so the saved
      // destinations are what restore it; the server never sends one back.
      const savedProfiles = parseStoredProfiles(raw["profiles"]);
      if (savedProfiles !== undefined) saved.profiles = savedProfiles;
      const savedDestinations = parseProfileDestinations(raw["profileDestinations"]) ?? {};
      // A data file written before the destinations had a key of their own
      // carries each one on its profile row; move it across so the upgrade keeps
      // every destination.
      for (const profile of savedProfiles ?? []) {
        if (
          profile.destinationVaultPath !== "" &&
          savedDestinations[profile.profileId] === undefined
        ) {
          savedDestinations[profile.profileId] = profile.destinationVaultPath;
        }
      }
      if (Object.keys(savedDestinations).length > 0) saved.profileDestinations = savedDestinations;
    }
    this._data = { ...DEFAULT_DATA, ...saved };
  }

  async loadProfiles(): Promise<void> {
    if (this._data.jwt === undefined) return;
    try {
      const response = await fetch(`${this._data.apiBaseUrl}/profiles`, {
        headers: { Authorization: `Bearer ${this._data.jwt}` },
      });
      if (!response.ok) return;
      const body: unknown = await response.json();
      if (!Array.isArray(body)) return;
      // The server owns the name and source path. The destination and the chosen
      // profile are plugin state: this read only reads the destination, and the
      // local selection survives a list read as long as the profile remains.
      const profiles = body.filter(isRecord).map((p): SyncProfile => {
        const profileId = typeof p["profileId"] === "string" ? p["profileId"] : "";
        return {
          profileId,
          name: typeof p["name"] === "string" ? p["name"] : "",
          sourceFolderPath: typeof p["sourceFolderPath"] === "string" ? p["sourceFolderPath"] : "",
          destinationVaultPath: this.destinationFor(profileId) ?? "",
        };
      });
      const activeProfileId = this.selectLocalProfileId(profiles);
      if (activeProfileId === undefined) {
        const { activeProfileId: _removed, ...rest } = this._data;
        this._data = { ...rest, profiles };
      } else {
        this._data = { ...this._data, profiles, activeProfileId };
      }

      // Clean up cursors and versions whose profile IDs no longer exist
      if (this._data.feedCursors !== undefined) {
        const profileIds = new Set(profiles.map((p) => p.profileId));
        const cleanedCursors: { [key: string]: string } = {};
        for (const [key, val] of Object.entries(this._data.feedCursors)) {
          if (profileIds.has(key)) {
            cleanedCursors[key] = val;
          }
        }
        this._data = { ...this._data, feedCursors: cleanedCursors };
      }

      if (this._data.feedEtags !== undefined) {
        const profileIds = new Set(profiles.map((p) => p.profileId));
        const cleanedEtags: FeedVersions = {};
        for (const [key, val] of Object.entries(this._data.feedEtags)) {
          if (profileIds.has(key)) {
            cleanedEtags[key] = val;
          }
        }
        this._data = { ...this._data, feedEtags: cleanedEtags };
      }

      await this.savePluginData();
    } catch {
      // Network errors are silently ignored.
    }
  }

  /**
   * The notice for a failed profile mutation: the server's own text after the
   * action, so a 404 and a 409 read differently, or `generic` when the body
   * carries nothing to show. A 401 whose body is only the middleware's code
   * reads as an expired session rather than `UNAUTHORIZED`.
   */
  private async failureNotice(generic: string, response: Response): Promise<string> {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return generic;
    }
    const message = readErrorMessage(body);
    return message === null ? generic : `${generic}: ${message}`;
  }

  /**
   * Selects the profile this device uses. Activation is local state: nothing
   * server-side guesses a profile, so this writes no request.
   */
  async setActiveProfile(id: string): Promise<void> {
    if (id === "") return;
    this._data = { ...this._data, activeProfileId: id };
    await this.savePluginData();
  }

  /**
   * Keeps the selected profile while the list still contains it; otherwise
   * selects the first listed profile, or keeps the current selection when the
   * list is empty so a just-created profile is not lost before the next read.
   */
  private selectLocalProfileId(profiles: readonly SyncProfile[]): string | undefined {
    const current = this._data.activeProfileId;
    if (current !== undefined && current !== "") {
      if (profiles.length === 0 || profiles.some((profile) => profile.profileId === current)) {
        return current;
      }
    }
    return profiles[0]?.profileId;
  }

  async createProfile(data: {
    name: string;
    sourceFolderPath: string;
    destinationVaultPath: string;
  }): Promise<void> {
    if (this._data.jwt === undefined) return;
    let response: Response;
    try {
      response = await fetch(`${this._data.apiBaseUrl}/profiles`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this._data.jwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: data.name, sourceFolderPath: data.sourceFolderPath }),
      });
    } catch {
      new Notice("Failed to create profile: network error");
      return;
    }
    if (!response.ok) {
      new Notice(await this.failureNotice("Failed to create profile", response));
      return;
    }
    // The request carries no destination, so the plugin records the one the
    // user typed against the profile the server just created. A body with no
    // id leaves that profile without a destination until it is edited.
    const created: unknown = await response.json().catch(() => undefined);
    const profileId = readProfileId(created);
    if (
      profileId !== undefined &&
      (this._data.activeProfileId === undefined || this._data.activeProfileId === "")
    ) {
      // The first profile this device creates becomes its local selection; a
      // later profile leaves the existing selection alone.
      this._data = { ...this._data, activeProfileId: profileId };
    }
    try {
      // Record the destination before the list read saves plugin data, so the
      // destination is saved with the created profile. The list read decides
      // nothing about the destination: it has its own key, which no list read
      // rewrites, so a failure or an eventually consistent answer cannot drop it.
      if (profileId !== undefined) {
        this.storeDestination(profileId, data.destinationVaultPath);
      }
      await this.loadProfiles();
      if (profileId !== undefined) {
        // Show the profile the POST created even when the list read has not
        // caught up with it, so the destination the user just typed takes effect
        // on the next sync instead of on some later refresh.
        if (this.profileFor(profileId) === undefined) {
          this.storeProfile({
            profileId,
            name: data.name,
            sourceFolderPath: data.sourceFolderPath,
            destinationVaultPath: data.destinationVaultPath,
          });
        }
        await this.savePluginData();
      }
    } catch {
      new Notice("Profile created, but its destination was not saved locally");
    }
    // Connecting first and creating the profile second is the normal flow, so
    // the poll must start here too: the connect callback found no profile and
    // started nothing. A creation that leaves no local selection still waits.
    if (!this.loadedNoProfiles() && this._data.activeProfileId !== undefined) {
      this.startSyncPolling();
    }
  }

  async editProfile(
    profileId: string,
    updates: Partial<Pick<SyncProfile, "name" | "sourceFolderPath" | "destinationVaultPath">>,
  ): Promise<void> {
    if (this._data.jwt === undefined) return;
    // The destination never reaches the server: it is plugin state, written to
    // plugin data below. Everything else in the update is the server's.
    const { destinationVaultPath, ...serverUpdates } = updates;
    try {
      if (Object.keys(serverUpdates).length > 0) {
        const response = await fetch(`${this._data.apiBaseUrl}/profiles/${profileId}`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${this._data.jwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(serverUpdates),
        });
        if (!response.ok) {
          new Notice(await this.failureNotice("Failed to edit profile", response));
          return;
        }
      }
      // The destination is plugin state with a home of its own, so it is
      // recorded whatever the profile list says next: an edit that carries a
      // destination keeps it even when the list omits the profile.
      if (destinationVaultPath !== undefined) {
        this.storeDestination(profileId, destinationVaultPath);
        await this.savePluginData();
      }
      await this.loadProfiles();
    } catch {
      new Notice("Failed to edit profile: network error");
    }
  }

  /**
   * The destination the plugin holds for a profile, or undefined when it has
   * none. This map is the destination's only home, because the server neither
   * accepts nor returns one. No profile list read writes to it, so a list that
   * omits a profile cannot drop that profile's destination. Only a delete this
   * device performs removes an entry: a list that omits a profile is not evidence
   * of deletion, since an eventually consistent read omits rows that exist. A
   * profile deleted on another device therefore leaves its entry behind, and that
   * entry costs one string until a list returns that id again. A profile with no
   * entry stops the drain; there is no fallback destination.
   */
  private destinationFor(profileId: string): string | undefined {
    return this._data.profileDestinations?.[profileId];
  }

  /**
   * Records the destination the user chose for a profile, in the map that no list
   * read rewrites and on the profile's entry so settings can render it without a
   * lookup.
   */
  private storeDestination(profileId: string, destinationVaultPath: string): void {
    this._noticedMissingDestination.delete(profileId);
    const profiles = this._data.profiles?.map((profile) =>
      profile.profileId === profileId ? { ...profile, destinationVaultPath } : profile,
    );
    this._data = {
      ...this._data,
      profileDestinations: { ...this._data.profileDestinations, [profileId]: destinationVaultPath },
      ...(profiles !== undefined ? { profiles } : {}),
    };
  }

  /** Forgets the destination of a profile this device confirmed deleted. */
  private forgetDestination(profileId: string): void {
    this._noticedMissingDestination.delete(profileId);
    const kept = Object.entries(this._data.profileDestinations ?? {}).filter(
      ([id]) => id !== profileId,
    );
    this._data = { ...this._data, profileDestinations: Object.fromEntries(kept) };
  }

  /**
   * Records a profile in the plugin's own copy of the list, so a profile the
   * server has not listed yet still shows with the destination the user chose.
   * A later list read replaces this copy; the destination survives in the map.
   */
  private storeProfile(profile: SyncProfile): void {
    const stored = this._data.profiles ?? [];
    const profiles = stored.some((candidate) => candidate.profileId === profile.profileId)
      ? stored.map((candidate) => (candidate.profileId === profile.profileId ? profile : candidate))
      : [...stored, profile];
    this._data = { ...this._data, profiles };
  }

  async deleteProfile(profileId: string): Promise<void> {
    if (this._data.jwt === undefined) return;
    try {
      const response = await fetch(`${this._data.apiBaseUrl}/profiles/${profileId}`, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${this._data.jwt}`,
        },
      });
      if (!response.ok) {
        new Notice(await this.failureNotice("Failed to delete profile", response));
        return;
      }
      if (this._data.activeProfileId === profileId) {
        const data = { ...this._data };
        delete data.activeProfileId;
        this._data = data;
      }
      // The delete is the only evidence that a destination is no longer wanted,
      // and it comes from this device.
      this.forgetDestination(profileId);
      await this.loadProfiles();
    } catch {
      new Notice("Failed to delete profile: network error");
    }
  }

  async savePluginData(): Promise<void> {
    await this.saveData(this._data);
  }

  async openAuthUrl(): Promise<void> {
    try {
      const returnUri = "obsidian://petroglyph/auth/callback";
      const response = await fetch(
        `${this._data.apiBaseUrl}/auth/url?returnUri=${encodeURIComponent(returnUri)}`,
      );
      if (!response.ok) {
        new Notice("Failed to get auth URL");
        return;
      }
      const body: unknown = await response.json();
      if (!isRecord(body) || !hasStringProp(body, "url")) {
        new Notice("Failed to get auth URL");
        return;
      }
      window.open(body.url, "_blank");
    } catch {
      new Notice("Failed to get auth URL");
    }
  }

  async openOneDriveAuthUrl(): Promise<void> {
    try {
      const headers: { [key: string]: string } = {};
      if (this._data.jwt !== undefined) {
        headers["Authorization"] = `Bearer ${this._data.jwt}`;
      }
      const response = await fetch(`${this._data.apiBaseUrl}/onedrive/auth-url`, { headers });
      if (!response.ok) {
        new Notice("Failed to get OneDrive auth URL");
        return;
      }
      const body: unknown = await response.json();
      if (!isRecord(body) || !hasStringProp(body, "url")) {
        new Notice("Failed to get OneDrive auth URL");
        return;
      }
      window.open(body.url, "_blank");
    } catch {
      new Notice("Failed to get OneDrive auth URL");
    }
  }

  async handleOneDriveCallback(params: { code: string; state: string }): Promise<void> {
    try {
      const headers: { [key: string]: string } = { "Content-Type": "application/json" };
      if (this._data.jwt !== undefined) {
        headers["Authorization"] = `Bearer ${this._data.jwt}`;
      }
      const response = await fetch(`${this._data.apiBaseUrl}/onedrive/connect`, {
        method: "POST",
        headers,
        body: JSON.stringify(params),
      });
      if (!response.ok) {
        this._log.error("auth", "onedrive connect failed", { status: response.status });
        new Notice("OneDrive connection failed");
        return;
      }
      this.setOneDriveConnected(true);
      await this.loadProfiles();
      const oneDriveStatus = this.loadedNoProfiles() ? "connected_no_profile" : "connected";
      this._data = { ...this._data, oneDriveStatus };
      await this.savePluginData();
      this.refreshSettingsUi();
      if (this.loadedNoProfiles()) {
        new Notice(NO_PROFILES_NOTICE);
      } else {
        this.startSyncPolling();
        new Notice("OneDrive connected");
      }
    } catch (error) {
      this._log.error("auth", "onedrive connect failed", { error: describeError(error) });
      new Notice("OneDrive connection failed");
    }
  }

  async pollStatus(): Promise<void> {
    if (this._data.jwt === undefined) return;
    try {
      const response = await fetch(`${this._data.apiBaseUrl}/status`, {
        headers: { Authorization: `Bearer ${this._data.jwt}` },
      });
      if (response.status === 410) {
        // A deleted profile answers 410: stop the sync poller and forget the
        // stale connected state, but keep every cursor, version and vault file.
        this.stopSyncPolling();
        if (this._data.oneDriveConnected !== false || this._data.oneDriveStatus !== undefined) {
          const { oneDriveConnected: _oc, oneDriveStatus: _os, ...rest } = this._data;
          this._data = { ...rest, oneDriveConnected: false };
          await this.savePluginData();
          this.refreshSettingsUi();
        }
        return;
      }
      if (!response.ok) return;
      const body: unknown = await response.json();
      if (!isRecord(body)) return;
      let stateChanged = false;
      const oneDrive = body["oneDrive"];
      if (isRecord(oneDrive)) {
        if (typeof oneDrive["connected"] === "boolean") {
          if (this._data.oneDriveConnected !== oneDrive["connected"]) {
            this.setOneDriveConnected(oneDrive["connected"]);
            stateChanged = true;
          }
        }
      }
      if (typeof body["oneDriveStatus"] === "string") {
        if (this._data.oneDriveStatus !== body["oneDriveStatus"]) {
          this._data = { ...this._data, oneDriveStatus: body["oneDriveStatus"] };
          stateChanged = true;
        }
      }
      if (!stateChanged) {
        return;
      }
      await this.savePluginData();
      this.refreshSettingsUi();
    } catch {
      // Network errors are silently ignored; the next poll will retry.
    }
  }
}

export default PetroglyphPlugin;
