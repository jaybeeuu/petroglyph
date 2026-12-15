/**
 * Canonical form of a profile's source folder path: no leading or trailing
 * slash and no repeated slashes. Graph delta reports every parent path
 * relative to the drive root ("onyx/NoteAir5C/Notebooks"), never with a leading
 * slash, so a leading slash makes the walker's prefix match unsatisfiable —
 * the profile then ingests nothing while reporting a clean run.
 *
 * The whole drive is "/": the one form the delta walker treats as "no prefix".
 */
export function normalizeSourceFolderPath(path: string): string {
  const collapsed = path.trim().replace(/\/+/g, "/");
  const stripped = collapsed.replace(/^\/+/, "").replace(/\/+$/, "");
  return stripped === "" ? "/" : stripped;
}

/** The message a client shows when a profile names no real source folder. */
export const SOURCE_FOLDER_REQUIRED_MESSAGE = "A source folder is required";

/**
 * Whether a profile's source folder names a folder below the drive root. A
 * blank, whitespace-only, "/" or "." path normalises to the whole drive, which
 * walks every file including the vault's own output.
 */
export function isValidSourceFolderPath(path: string): boolean {
  const normalized = normalizeSourceFolderPath(path);
  return normalized !== "/" && normalized !== ".";
}
