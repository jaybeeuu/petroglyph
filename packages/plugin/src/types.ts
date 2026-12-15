/**
 * The one empty-profile message. A connected user with no profile has nothing
 * to sync, so both the settings section and a manual sync say the same thing.
 */
export const NO_PROFILES_NOTICE = "No profiles yet - create one to start syncing";

export interface SyncProfile {
  profileId: string;
  name: string;
  sourceFolderPath: string;
  destinationVaultPath: string;
  active?: boolean;
}

export interface PluginData {
  apiBaseUrl: string;
  jwt?: string;
  refreshToken?: string;
  username?: string;
  oneDriveConnected?: boolean;
  oneDriveStatus?: string;
  syncIntervalMinutes?: number;
  feedCursors?: { [key: string]: string };
  /**
   * The version and vault path the vault last received for an item, per profile:
   * `{profileId: {itemId: {eTag, path}}}`. The drain skips a download only when
   * both match the entry served today, so an unchanged version is skipped and a
   * changed version, changed path, or missing file is downloaded and reconciled.
   * Cleared with the cursor by Reset Plugin State (local).
   */
  feedEtags?: FeedVersions;
  activeProfileId?: string;
  profiles?: SyncProfile[];
}

export interface RecordedFeedVersion {
  eTag: string;
  path: string;
}

export type FeedVersionMap = { [itemId: string]: RecordedFeedVersion };

export type FeedVersions = { [profileId: string]: FeedVersionMap };

export interface AuthCallbackParams {
  code: string;
  state: string;
}

export interface AuthCallbackResponse {
  jwt: string;
  refreshToken: string;
  username: string;
}
