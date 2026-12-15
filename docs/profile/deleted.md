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

Every profile-scoped route — files, delta, sync-trigger, status — answers **`410 Gone`** once
`deletedAt` is set. `GET /profiles` excludes the deleted profile, while `GET /profiles/:id` still
returns the row with `deletedAt` set. Every mutation is conditional on
`attribute_exists(userId) AND attribute_not_exists(deletedAt)`, so a delete that races a stream-driven
action wins.

The plugin's rule comes with it: **`410` means stop, never prune.** An empty page and a deleted
profile must not look the same to the client, because the client's prune step would read the second
as "every file vanished" and empty the vault — the one thing deletion must never do by accident. The
`410` is available from the moment `deletedAt` is written, so it is already true while the purge runs.

## Unreachability comes before cleanup

`deletedAt` removes the profile from `listProfiles`, so it is out of every list, out of the feed's
active-profile scope and out of every stored-key read path, and every profile-scoped route answers
`410`. Cleanup is therefore a storage-hygiene job. It is never a correctness race: no reader can be
serving a key the janitor is about to delete.

A concurrent stage is the one write that could outlive the delete. The dispatch apply path checks
that the profile is live (`attribute_exists(userId)` and `attribute_not_exists(deletedAt)`) before
it writes a staged row, so a walk still in flight does not write for a deleted profile.

## The janitor owns the cleanup

```mermaid
sequenceDiagram
    participant Client
    participant Api as DELETE /profiles/:id
    participant Profiles as sync_profiles
    participant Stream as sync_profiles stream
    participant Purge as profile-purge lambda
    participant Records as staged_records
    participant S3 as staged PDFs bucket

    Client->>Api: DELETE /profiles/p1
    Api->>Profiles: Set deletedAt
    Api-->>Client: 200
    Profiles-->>Stream: MODIFY (NewImage.deletedAt, OldImage without it)
    Stream->>Purge: invoke (filtered on the transition)
    Purge->>Records: query profileId = p1 and delete the staged rows
    Purge->>S3: delete the objects those rows named (NoSuchKey is success)
    Purge->>Profiles: conditional write of purgedAt
```

The janitor lives in the staging domain (`packages/staging-consumer`) because it deletes staged
rows and staged objects. The profile domain never learns what S3 is.

Ownership of what the delete touches:

| Resource                   | Owner of the purge         | Today                                                                                                                                                 |
| -------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| profile row                | retained for audit         | set `deletedAt`, never hard-deleted; `purgedAt` is written when the purge completes                                                                   |
| `staged_records` rows      | profile-purge lambda       | deleted                                                                                                                                               |
| staged S3 objects          | profile-purge lambda       | deleted                                                                                                                                               |
| change-log rows            | profile-purge lambda       | deferred: the change-log table is not on this epic branch; the change-log step belongs to the epic-onto-main rebase, owner bead filed by the reviewer |
| legacy `file_records` rows | the API handler, as before | deleted in the request                                                                                                                                |
| Graph subscription         | separate consumer          | not part of the purge lambda; the profile drops out of `listProfiles` so a future subscription consumer sees the same row change                      |

## What is removed, in order

The design document orders the purge as change-log rows first, then staged rows, then the S3
objects those rows named, then `purgedAt` on the profile row. This epic branch has no change-log
table, so there is nothing to delete in that first step yet; the change-log purge belongs to the
epic-onto-main rebase and the owner bead the reviewer filed. The janitor therefore deletes the
profile's staged rows first, then the S3 objects those rows named, then the handler writes `purgedAt`.

Each page of staged rows is read and its rows are deleted; the keys named by those rows are collected
and deleted only after the rows are gone. A missing row, a missing object and an empty page are all
success, so a redelivered stream record re-runs the same keyed deletes.

The delete uses the stored `s3Key`, as every other reader does. Before deleting, the janitor checks
that the key sits under `deriveStagingPrefix({ profileId })` — the single prefix function in
`packages/staging-contracts/src/keys.ts`, which ends with a slash so `p1` never matches `p10`. A key
that does not match is logged with only the `profileId` and `itemId` and the phrase "key outside
prefix"; its object is left alone, so a corrupt row can never delete another profile's object. The
row is deleted anyway: it is unreachable garbage, and the layout version is part of the key, so a
version bump alone puts every older row in that state. Keeping the row would stop the pass from ever
reaching zero.

## At least once, and idempotent

DynamoDB Streams delivers the row change at least once. A redelivery re-runs the same keyed deletes:

- deleting an already-missing object succeeds (`NoSuchKey` is treated as success),
- deleting an already-missing row succeeds,
- an empty page is success.

The event source mapping filters on the transition (`NewImage.deletedAt` present and
`OldImage.deletedAt` absent), so a rename, an edit or a later replay of an already-clean profile
does not start a purge. The handler repeats the check, so it is correct without the filter. An
unparseable or missing `OldImage` is not a proven deletion transition, so the handler fails closed:
it returns without purging. `REMOVE` records and replays are no-ops.

`purgedAt` is written by `markProfilePurged`, conditional on
`attribute_exists(deletedAt) AND attribute_not_exists(purgedAt)`. It is written once the purge is
complete; a second purge with `purgedAt` already set returns `already-purged` and leaves the first
timestamp in place without error.

## Bounded work and the handoff

One invocation reads `PURGE_PAGE_SIZE` (50) rows per page and deletes at most
`PURGE_OBJECT_BUDGET` (100) objects. Two network calls per row (delete row, delete object) is about
200 calls, roughly 10 seconds at 50 ms per call, with headroom under the Lambda's 60-second timeout.
When the budget runs out the invocation returns without writing `purgedAt` and reports the stream
record as a batch item failure. Streams redelivers the record, the purge starts again from the first
remaining row, and the loop converges. Three attempts then the message lands on the
`petroglyph-profile-purge-dlq-${workspace}` SQS queue. The stream mapping starts at `TRIM_HORIZON`.

A 24-hour stream retention bound is a **latency** bound, not a loss bound for a profile deleted while
the janitor is healthy. A record that ages out mid-purge leaves rows behind, and no scheduler on
this branch sweeps them yet; see _Not implemented here_.

## Access

The janitor's IAM policy names these actions and nothing wider:

| Action                                                                        | Resource                                 |
| ----------------------------------------------------------------------------- | ---------------------------------------- |
| `dynamodb:DescribeStream`, `dynamodb:GetRecords`, `dynamodb:GetShardIterator` | the `sync_profiles` stream               |
| `dynamodb:Query`, `dynamodb:DeleteItem`                                       | the `staged_records` table               |
| `dynamodb:UpdateItem`                                                         | the `sync_profiles` table                |
| `s3:DeleteObject`                                                             | `<staged bucket>/staging/*`              |
| `sqs:SendMessage`                                                             | the `petroglyph-profile-purge-dlq-<env>` |
| `logs:CreateLogStream`, `logs:PutLogEvents`                                   | the function's log group                 |

The purge never lists streams and never lists the bucket, so it has no `dynamodb:ListStreams` or
`s3:ListBucket` grant. Every object action is scoped to the layout root `staging/`, not to a version:
the version segment lives inside that root, so a layout bump (`v1` to `v2`) neither widens nor breaks
the grant.

## Limits

- Soft delete is irreversible through the API. There is no undelete.
- `DELETE` is idempotent and answers `200` on the second call. A hard `404` would make a retry look
  like a failure.
- Nothing in the user's vault is ever deleted by this path. The staged records and the staged S3
  objects are Petroglyph's, and the vault copy belongs to the user.
- The legacy `file_records` cascade still runs inside the request. It predates this model and is
  recorded here so its removal is a deliberate change, not a surprise.

## Not implemented here

- **Change-log rows.** The change-log table is not on this epic branch; the change-log purge step
  belongs to the epic-onto-main rebase and the owner bead filed by the reviewer.
- **The stuck-purge alarm.** An alarm on `deletedAt` older than an hour with `purgedAt` unset is a
  separate bead.
- **Orphan GC.** A bounded pass over staged rows whose `profileId` has no live profile needs the
  hourly reconciler. No reconciler exists here, so historical orphans stay until that lands.
- **The Graph subscription drop.** The same stream record drives the subscription consumer; it is a
  separate bead, not part of this purge lambda.
- **Walk cancellation.** Each page re-reading the profile row and stopping is a separate bead; this
  branch's apply guard closes the staged-write window only.
