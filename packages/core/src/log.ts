/**
 * Where the adapter writes one line, at one level.
 *
 * The level is a decision the call site makes, not something the sink infers:
 * INFO reports progress, WARN reports an outcome an operator should count but
 * must not page on, and ERROR reports a failure or a data-integrity fault — a
 * Graph or token failure, a land failure, a vault row that cannot be read, a
 * change whose eTag is missing, bytes that match no known type. A healthy walk
 * over healthy data therefore emits no ERROR line; a missing eTag, unknown
 * bytes, a malformed vault row, a poison trigger and a transient Graph/S3 throw
 * that SQS later recovers still log ERROR. Without a level a deferred walk and
 * a failed walk are indistinguishable to anything reading the log stream.
 */
export interface Logger {
  info(message: string, context?: unknown): void;
  warn(message: string, context?: unknown): void;
  error(message: string, context?: unknown): void;
}

/**
 * The default sink. Node sends `info` to stdout and `warn`/`error` to stderr,
 * and Lambda puts both streams in one CloudWatch log stream. A metric filter
 * matches the message text, not the stream, so the sink puts the level token
 * at the start of every line — `INFO <message>`, `WARN <message>`,
 * `ERROR <message>`. That makes a grep for `ERROR` and a CloudWatch metric
 * filter on `ERROR` match exactly the lines at that level.
 */
export const consoleLogger: Logger = {
  info(message, context) {
    if (context === undefined) {
      console.info(`INFO ${message}`);
    } else {
      console.info(`INFO ${message}`, context);
    }
  },
  warn(message, context) {
    if (context === undefined) {
      console.warn(`WARN ${message}`);
    } else {
      console.warn(`WARN ${message}`, context);
    }
  },
  error(message, context) {
    if (context === undefined) {
      console.error(`ERROR ${message}`);
    } else {
      console.error(`ERROR ${message}`, context);
    }
  },
};
