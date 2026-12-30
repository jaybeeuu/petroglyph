# Profile deletion

`DELETE /profiles/:id` removes a profile from service immediately and cleans up its stored data
afterwards. Nothing the user holds in their vault is deleted by this path.

## The delete is soft

The request writes one attribute and returns:

1. `deletedAt` (ISO timestamp) is set on the profile row.
2. The handler answers `200`. A repeated `DELETE` answers `200` again and writes nothing.
3. No event is written by the handler. The row change is the intent, and DynamoDB Streams
   delivers it at least once.

The row is retained for audit and for `purgedAt`. There is no undelete path through the API.

## One store filter and the 410 contract

`packages/core/src/sync-profile-db.ts` owns the reader rule. `listProfiles` drops soft-deleted rows;
`getProfile` still returns the row with `deletedAt` set. That asymmetry is deliberate: a
profile-scoped route resolves the row so it can answer `410` rather than `404`, and a read that hid
the row would turn every `410` into a `404`.

The profile-scoped routes — files, file download, sync-trigger, and `/status` only when no live
profile remains — answer **`410 Gone`** once `deletedAt` is set. `GET /profiles` excludes the
deleted profile, while `GET /profiles/:id` still returns the row with `deletedAt` set. Every mutation is conditional on
`attribute_exists(userId) AND attribute_not_exists(deletedAt)`, so a delete that races a stream-driven
action wins.

The plugin's rule comes with it: **`410` means stop, never prune.** An empty page and a deleted
profile must not look the same to the client, because the client's prune step would read the second
as "every file vanished" and empty the vault — the one thing deletion must never do by accident. The
`410` is available from the moment `deletedAt` is written, so it is already true while the purge runs.

## Unreachability comes before cleanup

`deletedAt` removes the profile from `listProfiles`, so it is out of every list and out of every
stored-key read path, and the profile-scoped files, download, sync-trigger and status routes answer
`410`. Cleanup is therefore a storage-hygiene job. It is never a correctness race: no reader can be
serving a key the janitor is about to delete.

## Walk cancellation and guarded writes

An in-flight walk re-reads its profile row with a strongly consistent read before each page is
fetched and again after the page is handled. If `deletedAt` is set, the walk stops with outcome
`cancelled`: it requests no further page, writes no terminal cursor, and enqueues no continuation
bell. A deleted profile is also skipped when a multi-profile bell fans out its remaining profiles
and when a queued continuation is picked up. This is a clean stop, not a failure, so SQS does not
redeliver the bell; the cancellation log line names only the `profileId`.

The dispatch apply path independently checks that the profile is live
(`attribute_exists(userId)` and `attribute_not_exists(deletedAt)`) before it writes a staged row,
and every staged index, change-log, event-log and cursor write is conditional on the same
condition. An S3 landing is prechecked against liveness, and a failed guarded event-log write after
it deletes the just-landed object. A crash between the S3 put and the guarded event-log write can
still leave one orphan object.

## The janitor owns the cleanup

```mermaid
sequenceDiagram
    participant Client
    participant Api as DELETE /profiles/:id
    participant Profiles as sync_profiles
    participant Stream as sync_profiles stream
    participant StreamHandler as profile-purge stream handler
    participant Queue as profile-purge SQS queue
    participant Worker as profile-purge worker
    participant Changes as staged_changes
    participant Events as event_log
    participant Deltas as delta_tokens
    participant Records as staged_records
    participant S3 as staged PDFs bucket

    Client->>Api: DELETE /profiles/p1
    Api->>Profiles: Set deletedAt
    Api-->>Client: 200
    Profiles-->>Stream: MODIFY (NewImage.deletedAt, OldImage without it)
    Stream->>StreamHandler: invoke (filtered on the transition)
    StreamHandler->>Queue: enqueue { userId, profileId }
    Queue->>Worker: deliver one purge message
    Worker->>Profiles: strong read; prove deletedAt is present
    loop bounded pass; continuation while work remains
        Worker->>Changes: BatchWriteItem deletes up to 1000 partition rows per pass
        Worker->>Events: query source = onedrive://profiles/p1 and batch-delete up to 1000 rows
        Worker->>Deltas: batch-delete the profileId = p1 row
        loop each staged-record page
            Worker->>S3: DeleteObjects up to 1000 prefix-checked keys (missing is success)
            Worker->>Records: BatchWriteItem after the object delete succeeds
        end
    end
    Worker->>Profiles: conditional write of purgedAt on completion
```

The janitor lives in the staging domain (`packages/staging-consumer`) because it deletes staged
rows and staged objects. The profile domain never learns what S3 is. The stream handler only
enqueues one message per deletion transition; the worker consumes the queue, runs one bounded
batched pass, and enqueues a continuation message when work remains. Before any destructive
step, the worker reads the profile row strongly and proves `deletedAt` is set. A missing or live
profile is logged and fails the message without touching storage. Genuine failures are retried by
SQS and reach the DLQ after `maxReceiveCount = 3`.

Ownership of what the delete touches:

| Resource                   | Owner of the purge         | Today                                                                                                                            |
| -------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| profile row                | retained for audit         | set `deletedAt`, never hard-deleted; `purgedAt` is written when the purge completes                                              |
| `staged_changes` rows      | profile-purge worker       | deleted in batches: every row in the profile partition, including `!seq` and `~change#` markers                                  |
| `event_log` rows           | profile-purge worker       | deleted in batches: every row with source `onedrive://profiles/<profileId>`                                                      |
| `delta_tokens` row         | profile-purge worker       | deleted: the row keyed by `profileId`                                                                                            |
| `staged_records` rows      | profile-purge worker       | deleted in batches after the object each row names                                                                               |
| staged S3 objects          | profile-purge worker       | deleted in batches with `DeleteObjects` before the staged rows that name them                                                    |
| legacy `file_records` rows | the API handler, as before | deleted in the request                                                                                                           |
| Graph subscription         | separate consumer          | not part of the purge lambda; the profile drops out of `listProfiles` so a future subscription consumer sees the same row change |

## What is removed, in order

Before deleting anything, the worker reads the profile row with a strongly consistent `GetItem`.
It runs the purge only when the row exists and carries `deletedAt`. A missing row or a live row
(one without `deletedAt`) never reaches the destructive pass; the worker logs the outcome and
reports the message as a failure so SQS retries it and moves it to the DLQ. This blocks a forged
queue message from wiping live profile data.

The worker deletes the profile's storage in this order:

1. **Change-log partition.** Every row in `staged_changes` for the `profileId`: the change rows,
   the `!seq` counter and the `~change#<changeId>` markers. Deletes use `BatchWriteItem`, at most
   25 deletes per call, retrying `UnprocessedItems` until DynamoDB reports none left.
2. **Event log.** Every row in `event_log` whose `source` is `onedrive://profiles/<profileId>`, in
   the same `BatchWriteItem` batches.
3. **Delta cursor.** The `delta_tokens` row keyed by the `profileId`.
4. **Staged records and objects.** For each page of staged rows, the prefix-checked S3 keys are
   deleted with `DeleteObjects` (at most 1000 keys per call). Only after the object delete succeeds
   does the worker remove the rows that named them with `BatchWriteItem`. A missing row, a missing
   object and an empty page are all success, so a redelivered message re-runs the same idempotent
   deletes.
5. **`purgedAt`.** The worker writes it on the profile row only after a pass reports complete. It
   classifies the result: `purged` and `already-purged` are success; `missing` and `not-deleted` are
   logged and failed so the message reaches the DLQ rather than being swallowed.

Every purge enumeration read uses a strongly consistent read (`ConsistentRead: true`): the
change-log partition query, the event-log source query and the staged-record page query. A row
written just before `deletedAt` is therefore seen by the purge and the pass converges to zero.

A pass stops at a budget before starting the next step. Every delete already made is permanent, so
the worker enqueues a continuation and the next pass re-reads what is left and resumes from there.

The delete uses the stored `s3Key`, as every other reader does. Before deleting, the janitor checks
that the key sits under `deriveStagingPrefix({ profileId })` — the single prefix function in
`packages/staging-contracts/src/keys.ts`, which ends with a slash so `p1` never matches `p10`. A key
that does not match is logged with only the `profileId` and `itemId` and the phrase "key outside
prefix"; its object is left alone, so a corrupt row can never delete another profile's object. The
row is deleted anyway: it is unreachable garbage, and the layout version is part of the key, so a
version bump alone puts every older row in that state. Keeping the row would stop the pass from ever
reaching zero. Row-only deletes count against the same staged budget as object deletes, so a
mismatch-heavy profile stops at the budget and hands off a continuation instead of looping across
every page in one invocation.

## At least once, and idempotent

DynamoDB Streams delivers the row change at least once, and the stream handler enqueues one purge
message per deletion transition. SQS delivers the purge message at least once, and a duplicate
delivery or a duplicate continuation is harmless: the worker's strong profile read still sees
`deletedAt`, the purge re-runs the same deletes, and a second `markProfilePurged` reports
`already-purged` and leaves the first timestamp in place.

- deleting an already-missing object succeeds (`DeleteObjects` treats missing keys as success),
- deleting an already-missing staged row, event-log row, change-log row or delta cursor row succeeds,
- an empty or missing partition is success.

The event source mapping filters on the transition (`NewImage.deletedAt` present and
`OldImage.deletedAt` absent), so a rename, an edit or a later replay of an already-clean profile
does not start a purge. The stream handler repeats the check, so it is correct without the filter.
An unparseable or missing `OldImage` is not a proven deletion transition, so the handler fails
closed: it returns without enqueuing. `REMOVE` records and replays are no-ops.

`purgedAt` is written by `markProfilePurged`, conditional on
`attribute_exists(deletedAt) AND attribute_not_exists(purgedAt)`. It is written once the purge is
complete; a second purge with `purgedAt` already set returns `already-purged` and leaves the first
timestamp in place without error. The worker classifies every result and logs it: `missing` and
`not-deleted` fail the message so SQS retries and dead-letters the anomaly. The worker's strong
liveness precheck stops a missing or live row before the destructive pass, and `markProfilePurged`
keeps the same judgement at the completion write. The purge worker role has `dynamodb:GetItem` on
`sync_profiles` for both reads.

## Bounded work and the SQS handoff

The stream handler does one thing per deletion record: validate the image with zod, enqueue one
message `{ userId, profileId }` on `petroglyph-profile-purge-${workspace}`, and return success. An
enqueue failure fails that stream record for retry; progress never depends on stream retries.

One worker invocation is one bounded pass:

- it reads the profile strongly and continues only when `deletedAt` is present;
- it reads up to `PURGE_PAGE_SIZE` (1000) staged rows per page;
- it deletes at most `PURGE_ROW_BUDGET` (1000) rows from the `staged_changes` partition;
- it deletes at most `EVENT_LOG_PURGE_ROW_BUDGET` (1000) rows from the `event_log` partition;
- it deletes the single `delta_tokens` row;
- it deletes at most `PURGE_OBJECT_BUDGET` (1000) staged objects with `DeleteObjects` (up to 1000
  prefix-checked keys per call), deleting each staged row with `BatchWriteItem` (up to 25 deletes
  per call, retrying `UnprocessedItems`) only after its object delete succeeds. Prefix-mismatched
  rows delete row-only and count against this same budget.

When any budget runs out, the worker enqueues a continuation message `{ userId, profileId }` on the
same queue and returns success without writing `purgedAt`. The next pass re-reads the remaining rows,
so progress is the remaining data and duplicate continuations converge. A profile larger than three
times the old 100-object budget (for example 400 objects) converges with the batched 1000-object
pass and continuation instead of relying on stream redelivery.

A genuine error — a failed profile read, a missing or live profile, a storage failure, a failed
continuation send, or an abnormal `markProfilePurged` result — fails the SQS message. The queue's redrive policy sets `maxReceiveCount = 3`, so a message
that fails three receives moves to the `petroglyph-profile-purge-dlq-${workspace}` queue. The
DynamoDB stream mapping no longer has a 1000-retry progress loop: a poison message or exhausted pass
is handled by the queue and never consumes the stream mapping's retry budget or blocks the shard.

A 24-hour queue retention bound is a **latency** bound, not a loss bound for a profile deleted while
the janitor is healthy. A message that expires mid-retry leaves rows behind, and no scheduler on
this branch sweeps them yet; the stuck-purge alarm below makes that visible. See _Not implemented
here_.

## Access

IAM is split by role. The stream handler can only read the profile stream and enqueue purge
messages; the worker owns storage deletion and continuation sends.

| Role           | Action                                                                        | Resource                                                            |
| -------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| stream handler | `dynamodb:DescribeStream`, `dynamodb:GetRecords`, `dynamodb:GetShardIterator` | the `sync_profiles` stream                                          |
| stream handler | `sqs:SendMessage`                                                             | the `petroglyph-profile-purge-<env>` queue                          |
| stream handler | `logs:CreateLogStream`, `logs:PutLogEvents`                                   | the stream handler's log group                                      |
| worker         | `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:GetQueueAttributes`           | the `petroglyph-profile-purge-<env>` queue                          |
| worker         | `sqs:SendMessage`                                                             | the `petroglyph-profile-purge-<env>` queue (continuations)          |
| worker         | `dynamodb:Query`, `dynamodb:BatchWriteItem`                                   | the `staged_records` table                                          |
| worker         | `dynamodb:Query`, `dynamodb:BatchWriteItem`                                   | the `staged_changes` table                                          |
| worker         | `dynamodb:Query`, `dynamodb:BatchWriteItem`                                   | the `event_log` table                                               |
| worker         | `dynamodb:BatchWriteItem`                                                     | the `delta_tokens` table                                            |
| worker         | `dynamodb:GetItem`, `dynamodb:UpdateItem`                                     | the `sync_profiles` table (strong liveness precheck and `purgedAt`) |
| worker         | `s3:DeleteObject`                                                             | `<staged bucket>/staging/*`                                         |
| worker         | `logs:CreateLogStream`, `logs:PutLogEvents`                                   | the worker's log group                                              |

The SQS redrive policy delivers failed messages to `petroglyph-profile-purge-dlq-<env>` after
three receives; the queue service performs that redrive, so no Lambda role carries a DLQ send
grant. The purge never lists the bucket, so it has no `s3:ListBucket` grant. The stream handler
omits `dynamodb:ListStreams` because that action supports no resource types, so IAM allows it only
with `"Resource": "*"`; the project's least-privilege rule forbids new wildcard resources, and the
scoped `ListStreams` grant on the other stream roles does not authorise the action. AWS's
`AWSLambdaDynamoDBExecutionRole` uses `"Resource": "*"` for this action. If QA reports
`AccessDenied` for `ListStreams`, allowing it needs an explicit wildcard decision. The IAM action
for the batched `DeleteObjects` API is `s3:DeleteObject`; every object action is scoped to the
layout root `staging/`, not to a version, so a layout bump (`v1` to `v2`) neither widens nor breaks
the grant.

## Stuck-purge alarm

`petroglyph-stuck-purge-alarm-${workspace}` runs hourly from an EventBridge schedule. It scans
`sync_profiles` for rows with `deletedAt` present and `purgedAt` absent, counts the rows whose
`deletedAt` is older than one hour, and publishes that count as the `StuckPurgeProfiles` metric in
the `Petroglyph/ProfilePurge` namespace with an `Environment` dimension. The
`petroglyph-stuck-purge-${workspace}` alarm enters the ALARM state when the count is at least one.
The alarm has no `alarm_actions`, and `packages/infra` defines no `aws_sns_topic`; the metric-only
alarm is a recorded accepted risk and notifies nobody by accepted decision. The metric is emitted
through Lambda's Embedded Metric Format logs, so the alarm role needs only
`dynamodb:Scan` on `sync_profiles` and its log-group grants.

The check is a full-table scan because the table has no index on `deletedAt`; the server filters
after reading the rows, so the hourly cost grows with the profiles table. The scan is eventually
consistent, so a row written moments before a sweep waits until the next one.

## Limits

- Soft delete is irreversible through the API. There is no undelete.
- `DELETE` is idempotent and answers `200` on the second call. A hard `404` would make a retry look
  like a failure.
- Nothing in the user's vault is ever deleted by this path. The staged records, staged S3 objects,
  change-log rows, event-log rows and delta cursor are Petroglyph's, and the vault copy belongs to
  the user.
- The legacy `file_records` cascade still runs inside the request. It predates this model and is
  recorded here so its removal is a deliberate change, not a surprise.

## Not implemented here

- **Orphan GC.** A bounded pass over staged rows whose `profileId` has no live profile needs the
  hourly reconciler. No reconciler exists here, so historical orphans stay until that lands.
- **The Graph subscription drop.** The same stream record drives the subscription consumer; it is a
  separate bead, not part of this purge lambda.
- **Change-log retention for live profiles.** Purge removes the deleted profile's partition; the
  retention policy for live change-log rows and markers is separate work.
