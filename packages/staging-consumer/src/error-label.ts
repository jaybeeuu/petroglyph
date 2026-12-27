/** The error's name only: an S3 error message can echo the object key. */
export function errorLabel(error: unknown): string {
  return error instanceof Error ? error.name : "unknown error";
}
