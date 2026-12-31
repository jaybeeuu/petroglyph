import { createHash } from "node:crypto";
import type { CloudEvent, EventSource } from "@petroglyph/events";
import { fileDeletedEvent, fileStagedEvent } from "@petroglyph/staging-contracts";
import { errorLabel } from "./error-label.js";
import type { Queue } from "./queue.js";

export interface ForwardDependencies<WireRecord> {
  source: EventSource<WireRecord>;
  queue: Queue<CloudEvent<unknown>>;
  log?: (message: string) => void;
}

export interface ForwardResult {
  forwarded: number;
  ignored: number;
  failed: number;
}

/**
 * The staged_events queue has content-based deduplication disabled, so every
 * send must carry an explicit token. It is derived from the CloudEvent
 * identity that the event log already dedupes on — `source`+`id` — not from
 * the payload shape, so a re-send of the same event dedupes and a payload
 * change does not.
 *
 * It is a hash rather than the raw identity because SQS restricts the value to
 * alphanumerics and a limited set of punctuation, and an event id carries the
 * provider's own version string verbatim: OneDrive eTags are quoted ETag
 * literals (`"{GUID},22"`), so SQS rejected every row with
 * `InvalidParameterValue ... MessageDeduplicationId`. Stripping the illegal
 * characters would risk two distinct ids colliding; a digest cannot. The
 * CloudEvent id stays in the message body, so traceability is unchanged.
 */
function deduplicationId(event: CloudEvent<unknown>): string {
  return createHash("sha256").update(`${event.source}#${event.id}`).digest("hex");
}

/**
 * 6.5.2.2 forwarder: event-log rows → the staging domain's INTERNAL FIFO queue
 * (MessageGroupId = profileId). Each row is a CE document (Q8); rows are parsed
 * through the registered events, so only validated business events ever reach
 * the queue. Rows the transport reports as carrying no event are ignored;
 * malformed rows are skipped with a loud log and the batch continues (Streams
 * redelivers on batch failure, not per row). The transport's wire shape lives
 * behind the EventSource port, not here.
 */
export async function forwardStreamRecords<WireRecord>(
  records: WireRecord[],
  deps: ForwardDependencies<WireRecord>,
): Promise<ForwardResult> {
  const log = deps.log ?? console.error;
  let forwarded = 0;
  let ignored = 0;
  let failed = 0;

  for (const record of records) {
    const rawDoc = deps.source.readDocument(record);
    if (rawDoc === undefined) {
      ignored += 1;
      continue;
    }

    let document: unknown;
    try {
      document = JSON.parse(rawDoc);
    } catch (error) {
      failed += 1;
      log(`[forwarder] malformed event-log row (${rawDoc.length} bytes): ${errorLabel(error)}`);
      continue;
    }

    let parsed: CloudEvent<unknown>;
    try {
      parsed = fileStagedEvent.parse(document) as CloudEvent<unknown>;
    } catch {
      try {
        parsed = fileDeletedEvent.parse(document) as CloudEvent<unknown>;
      } catch (error) {
        failed += 1;
        log(`[forwarder] unparseable event-log row (${rawDoc.length} bytes): ${errorLabel(error)}`);
        continue;
      }
    }

    const profileId = (parsed.data as { profileId?: unknown }).profileId;
    await deps.queue.send(parsed, {
      messageDeduplicationId: deduplicationId(parsed),
      ...(typeof profileId === "string" ? { messageGroupId: profileId } : {}),
    });
    forwarded += 1;
  }

  return { forwarded, ignored, failed };
}
