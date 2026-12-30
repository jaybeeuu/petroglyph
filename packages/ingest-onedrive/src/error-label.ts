/**
 * The error's name only. An error message can echo sensitive values — a fetch
 * error carries the Graph resume link and its delta token, and an S3 error can
 * name the object key — so log lines must identify failures by name alone.
 */
export function errorLabel(error: unknown): string {
  return error instanceof Error ? error.name : "unknown error";
}
