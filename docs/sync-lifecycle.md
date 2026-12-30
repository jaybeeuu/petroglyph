# Sync lifecycle

How a file travels from OneDrive into an Obsidian vault, and what may never be true while it does. This is the reference a reviewer cites. It states the settled 2026-11-15 profile-flow design: one profile owns one subscription, there is no reconciler, and the client owns its destination and cursor. Where the code on `origin/main` does not yet match the design, the section carries a `(not yet implemented: id)` marker and a **Today** paragraph naming the code that runs. Terms follow [docs/glossary.md](glossary.md). Components, tables and presigned URLs are owned by [ARCHITECTURE.md](../ARCHITECTURE.md); auth, token rotation, `/status` and lifecycle notifications by [docs/authentication.md](authentication.md); the catch-up sweep, Sync Now, dedupe, adapter log levels and delta budgets by [docs/ops.md](ops.md); test layers and harnesses by [docs/testing.md](testing.md); response envelopes and opaque cursors by [docs/api-conventions.md](api-conventions.md).

Glossary terms — user, provider, connection, profile, change log, `seq`, sync unit, `connected_no_profile`, subscription registry — keep their glossary meanings. **Token vault**: `token_vaults`, keyed `(userId, provider)`, the only OneDrive grant store. **Subscription**: one Graph subscription for one profile, keyed `(profileId, provider)` in the registry. **Bell**: a delta-trigger queue message that wakes the adapter to walk a profile's folder. **Walk**: the adapter's Graph delta pass over that folder. **Land**: download bytes and write them under the S3 staging prefix. **Stage**: dispatch's write of the staged index row and its change-log `seq`. **Cursor**: the opaque client position `{profileId, seq}`. **Reconciler**: a loop that diffs desired roots against the registry; the settled design has none.

## Domains

```mermaid
flowchart LR
  subgraph ClientSide
    P[Obsidian plugin]
  end
  subgraph ServerSide
    A[API lambda] -->|profile row stream| V[Subscription consumer]
    V -->|subscribe or remove| G[Microsoft Graph]
    V -->|registry row| R[Subscription registry]
    E[Hourly renewer] -->|renew| G
    E -->|expiry index| R
    G -->|change notification| W[Webhook receiver]
    W -->|look up subscriptionId| R
    W -->|one bell per profile| B[Bell queue]
    B -->|wake| D[Adapter]
    D -->|walk folder delta| G
    D -->|land bytes| S
    D -->|emit events| DP[Dispatch]
    DP -->|index row and seq| S
    F[Delivery] -->|change log and index| S
  end
  P -->|profiles| A
  F -->|files with eTag and nextToken| P
```

Four facts, four owners. Nothing else may write them:

| Fact                                                         | Owner                                                                         | Never written by              |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------- | ----------------------------- |
| Grants and connection status                                 | connection (`OAuthTokenResolver` writes `token_vaults`; `users` holds status) | profiles, staging, client     |
| Which profiles exist and their source root                   | profile rows (`sync_profiles`)                                                | subscriptions, ingest, client |
| Graph subscription, folder itemId, deltaLink, secret, expiry | subscription registry (`graph_subscriptions`)                                 | profiles, client              |
| Staged content and its change order                          | staging (`staged_records`, `staged_changes`)                                  | client, Graph                 |

Destination, delivery cursor and the record of files written are client state in the vault (not yet implemented: petroglyph-n20i.14 (plugin state in the vault)); no server table owns them.

**Today** `OAuthTokenResolver` and `DynamoDBTokenStore` in `packages/core/src/tokens/` are the sole `token_vaults` path; `getStatusEndpoint` in `packages/api/src/status.ts` derives status from `token_vaults` and `users` and reads profiles only for presence. The change log and `seq` are implemented in `DynamoDBStagedChangeLog` (`packages/staging-contracts/src/change-log-ddb.ts`), written by `applyStaged` and `applyDeleted` (`packages/staging-consumer/src/index-apply.ts`). The registry table exists in `packages/infra/dynamodb.tf` with `subscriptionId-index` and `expiry-index`; no adapter code reads or writes it yet (not yet implemented: petroglyph-n20i.3 (the subscription queue and subscribe action), petroglyph-n20i.12 (the hourly renewer)). The Graph delta cursor lives per profile in `delta_tokens`, keyed `profileId` (petroglyph-n20i.11).

## 1. Connect authorises; nothing else

```mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant G as Microsoft Graph
  C->>A: POST /onedrive/connect
  A->>G: exchange code for tokens
  A->>A: write token_vaults row, delete legacy row, mark users connected
  Note over A: no profile, no subscription, no bell
  A-->>C: 200 connected
```

**Today** this holds: `connectOnedriveEndpoint` in `packages/api/src/onedrive-connect.ts` writes the vault, deletes the legacy row and calls `markConnected`; it creates no profile and no subscription. Tests: `packages/api/src/onedrive-connect.test.ts` "registers no Graph subscription and reaches no Graph endpoint" and "writes no SyncProfile row for a user who has none"; `packages/api/src/onedrive-connect.integration.test.ts` "writes the connection row into the token vault and leaves no legacy copy". Token storage and refresh belong to [docs/authentication.md](authentication.md#token-lifecycle).

## 2. Create a profile — write intent, subscribe, enqueue the bell

```mermaid
sequenceDiagram
  participant P as Plugin
  participant A as API lambda
  participant T as sync_profiles
  participant C as Subscribe action
  participant R as Subscription registry
  participant B as Bell queue
  participant D as Adapter
  participant G as Microsoft Graph
  P->>A: POST /profiles
  A->>T: conditional write profile row, subscriptionState pending
  A-->>P: 201 profile
  T-->>C: stream record through the profile-subscription queue, one message
  C->>T: read profile, reject if deletedAt is set
  C->>R: write pending registry row with root and folder itemId
  C->>B: bell for this profile before any Graph call
  B->>D: adapter wakes
  D->>G: folder delta from deltaLink or no token
  C->>G: list subscriptions, adopt one carrying this profileId, else create
  C->>R: conditional write active with the returned subscriptionId, secret, expiry
  Note over C: three failed Graph attempts write subscriptionState failed and dead-letter the message
```

**Today** (not yet implemented: petroglyph-n20i.3 (the profile-subscription queue and idempotent subscribe action), petroglyph-n20i.9 (the ordered source-root change action)) `createProfileEndpoint` in `packages/api/src/profiles.ts` writes the row with no server-side active flag and answers 201 (the destination and profile selection are plugin state and never sent to the server); `sync_profiles` has a stream with `NEW_AND_OLD_IMAGES` feeding the profile-purge stream handler, which enqueues to the purge queue consumed by the purge worker (petroglyph-n20i.23), but there is no subscription queue, subscribe action or registry writer. Files appear only when the catch-up sweep or Sync Now bells the connection (owned by [docs/ops.md](ops.md)); the walk reads the drive root and filters by root in `walkDelta` (`packages/ingest-onedrive/src/delta/delta-walk.ts`). Tests: `packages/api/src/profiles.test.ts` "creates and stores a profile with a generated UUID and correct defaults" and "writes no active flag for a second profile either".

## 3. A change arrives in OneDrive

```mermaid
sequenceDiagram
  participant G as Microsoft Graph
  participant W as Webhook receiver
  participant R as Subscription registry
  participant Q as Bell queue
  participant D as Adapter
  participant DP as Dispatch
  participant S as Staged store and change log
  G->>W: POST /webhooks/onedrive
  alt validationToken present
    W-->>G: echo token as plain text, 200
  else notification
    W->>R: read subscription by subscriptionId, validate clientState secret
    W->>Q: one bell for this profile when it matches
    Note over W: mismatch or unknown answers 4xx and enqueues nothing
  end
  Q->>D: adapter wakes
  D->>R: read deltaLink for this profile
  D->>G: folder delta from deltaLink or no token
  G-->>D: changed items including deletions
  D->>DP: land bytes and emit events via event log and forwarder
  D->>Q: continuation bell before commit when the page budget is spent
  D->>R: one transaction, page events and new deltaLink
  DP->>S: upsert index row and append change-log seq
```

**Today** the webhook receiver is the legacy `handler` in `packages/ingest-onedrive/src/index.ts` (not yet implemented: petroglyph-y5bm.3 (the webhook receiver)): it echoes `validationToken`, requires a non-null `resourceData` (so a drive-root notification carrying null answers 400), checks only that `clientState` is non-empty, and enqueues the legacy ingest queue with `profileId: "default"` and `userId: clientState` — it treats the userId as the user selector and never enqueues a delta bell. The settled design authenticates with a per-subscription shared secret in `clientState`, not the userId, and looks the notification up by `subscriptionId` through `subscriptionId-index` (petroglyph-y5bm.3 (the webhook receiver)). The bell body is connection-scoped `{userId, provider}` (`deltaTriggerSchema` in `packages/contracts/src/delta-trigger.ts`); `buildDeltaRunner` (`packages/ingest-onedrive/src/lambda.ts`) reads every `enabled` profile (legacy `active` attributes are ignored) and `walkDelta` walks the drive root before filtering by root. The atomic page-and-deltaLink transaction is not built: page events are landed first, then `walkDelta` writes the terminal per-profile `delta_tokens` row keyed by `profileId`, or `runDeltaSync` (`packages/ingest-onedrive/src/adapter/sync.ts`) writes the deferred resume link and then enqueues the continuation; `walkDelta` budgets 20 pages or 180 s (`DEFAULT_PAGE_BUDGET`, `DEFAULT_TIME_BUDGET_MS`), not 100 items. Each page re-reads the profile row with a strongly consistent read and stops with outcome `cancelled` when `deletedAt` is set, writing no cursor and enqueuing no continuation bell; the adapter re-checks liveness immediately before a continuation send, and a delete in the remaining gap can leave at most one no-op bell whose invocation re-checks liveness before fetching or writing (petroglyph-n20i.8). Folder-scoped walking has no owner bead aligned with the 1:1 design yet. Not yet implemented: petroglyph-n20i.10 (commit a page and its deltaLink in one conditional transaction). Catch-up schedule, dedupe, Sync Now and adapter log levels are owned by [docs/ops.md](ops.md). Tests: `packages/ingest-onedrive/src/index.test.ts` "enqueues file metadata for valid notifications"; `packages/ingest-onedrive/src/adapter/sync.test.ts` "a walk that spends its page budget lands what it fetched, leaves the cursor untouched and re-enqueues a continuation carrying the resume link".

## 4. The client pulls changes

```mermaid
sequenceDiagram
  participant P as Plugin
  participant F as Delivery
  participant S as Change log and index
  P->>F: GET /profiles/:id/files?after=<seq>
  Note over F: JWT userId scopes reads to that user's profiles
  F->>S: change-log rows after seq, then index records, presign stored s3Key after the profile-prefix check
  F-->>P: files with eTag and nextToken
  P->>P: skip when eTag and recorded path match, else write
  Note over P,F: rejected cursor restarts once at head, 410 stops and never prunes
```

**Today** `createFilesRouter` (`packages/staging-delivery/src/app.ts`) reads the change log through `buildFeed` (`packages/staging-delivery/src/feed.ts`), scoped to the caller's `userId` from the JWT and to the profile named in the path (`/profiles/{id}/files` and `/profiles/{id}/files/{itemId}`). An unknown profile answers 404, a soft-deleted profile answers 410 from the moment `deletedAt` is written, and a disabled profile answers `409 profile_inactive` — never an empty 200 page. There is no server-side `active` flag; profile selection lives in the plugin. The feed resumes by `after=<seq>`, which accepts a bare change-log seq or the opaque `nextToken` cursor (`{profileId, seq}` encoded by `encodeFeedCursor` and `decodeFeedCursor` in `packages/staging-delivery/src/cursor.ts`); `limit` is capped at 100 and defaults to 25, `.strict()` rejects unknown query params, and a malformed, out-of-range, or foreign-profile cursor answers 400. Delete rows advance the cursor and are not served; entries carry `eTag`; the body is `{files, nextToken}`. Before presigning a record's stored `s3Key`, the feed checks that the key sits under `deriveStagingPrefix({ profileId })` for the requested profile; a record whose key names another profile is omitted and never signed. Tests: `packages/staging-delivery/src/app.test.ts` "serves a page after a raw change-log seq and returns 200", "answers 409 profile_inactive for a disabled profile instead of an empty feed" and "rejects a cursor bound to a profile the user does not own (auth scoping)"; `packages/staging-delivery/src/feed.test.ts` "advances the cursor past delete rows without serving them".

## 5. Delete a profile — soft delete, 410, purge

```mermaid
sequenceDiagram
  participant P as Plugin
  participant A as API lambda
  participant T as sync_profiles
  participant J as Purge stream handler
  participant Q as Purge queue
  participant W as Purge worker
  participant V as Subscription consumer
  participant R as Subscription registry
  participant G as Microsoft Graph
  P->>A: DELETE /profiles/:id
  A->>T: conditional write deletedAt
  A-->>P: 200, every profile route answers 410 Gone
  Note over P: on 410 the plugin stops and prunes nothing, optional vault removal deletes only files this plugin recorded writing
  T-->>J: stream record, deletedAt added, also delivered to the subscription consumer
  J->>Q: enqueue {userId, profileId}
  Q->>W: deliver purge message
  W->>T: batch-delete change-log rows, event-log rows, delta cursor, staged rows and S3 objects, then set purgedAt last
  V->>R: read registry row by profileId and provider
  V->>G: delete subscriptionId or list and match clientState
  V->>R: delete the registry row
```

**Today** `deleteProfileEndpoint` in `packages/api/src/profiles-crud.ts` sets `deletedAt` on the row and answers `200`; a repeat delete answers `200` and writes nothing, and the first `deletedAt` survives. It deletes legacy `file_records` (`deleteFileRecordsForProfile`) and rewrites no sibling profile. `listProfiles` excludes deleted rows, `getProfile` still returns the row with `deletedAt`, and the profile-scoped files, download, sync-trigger and `/status` routes answer `410`; every mutation is conditional on `deletedAt` absent. `sync_profiles` has a `NEW_AND_OLD_IMAGES` stream whose deletion transition drives the profile-purge stream handler (`packages/staging-consumer/src/profile-purge-lambda.ts`): it enqueues one `{ userId, profileId }` message on the SQS purge queue. The profile-purge worker (`packages/staging-consumer/src/profile-purge-worker-lambda.ts`) consumes the queue, batch-deletes the change-log partition, event-log rows, delta cursor, staged rows and S3 objects, then writes `purgedAt` last. When work remains it enqueues a continuation and returns success; genuine failures reach the DLQ after `maxReceiveCount = 3`, and the stream mapping no longer carries a 1000-retry progress loop. Dispatch and staging writes carry a live-profile guard, and the dispatch entrypoint resolves the profile through `profileId-index` (petroglyph-n20i.7.6). Walk cancellation (petroglyph-n20i.8) re-reads the profile row on every page and immediately before a continuation send, stops cleanly on `deletedAt` with no continuation bell, and skips deleted profiles during fan-out. A delete between the final re-check and the SQS send can enqueue one no-op bell; that bell's invocation re-checks liveness before fetching and writes nothing. The stuck-purge alarm (petroglyph-4was) runs hourly from an EventBridge schedule: it scans `sync_profiles` for rows with `deletedAt` older than an hour and `purgedAt` unset, emits the `StuckPurgeProfiles` metric, and the metric alarm enters ALARM when the count is at least one. The metric-only alarm is an accepted risk: it has no notification action and notifies nobody by accepted decision (section 5). There is no server-side `active` flag: profile creation, update and delete never read or write it, and the plugin holds which profile each device uses. Tests: `packages/api/src/profiles-crud.integration.test.ts` "sets deletedAt and keeps the row instead of removing it", "answers a repeat delete with 200 and keeps the first deletedAt" and "keeps a deleted profile out of the list but readable by id"; `packages/staging-consumer/src/profile-purge-lambda.test.ts`; `packages/staging-consumer/src/profile-purge-worker.test.ts`; `packages/staging-consumer/src/profile-purge.integration.test.ts`; `packages/staging-consumer/src/profile-purge-handoff.integration.test.ts`; `packages/staging-delivery/src/app.test.ts` "answers 410 with a branchable code once the profile is soft-deleted".

## 6. Maintenance — profile-stream consumer and hourly renewer

```mermaid
sequenceDiagram
  participant T as sync_profiles
  participant V as Subscription consumer
  participant R as Subscription registry
  participant Q as Bell queue
  participant G as Microsoft Graph
  participant E as Hourly renewer
  T-->>V: stream record for INSERT, root change or soft delete
  alt profile created, no row
    V->>R: write intent row pending
    V->>Q: bell before any Graph call
    V->>G: adopt by clientState else create for root
    V->>R: conditional write active, subscriptionId, expiry
  else root changed
    V->>R: rewrite row pending with new root
    V->>Q: bell for new root before Graph call
    V->>G: delete old subscriptionId, adopt by clientState else create
    V->>R: conditional write active
  else soft-deleted
    V->>G: delete subscriptionId
    V->>R: delete row
  end
  loop each expiring row on the hourly tick
    E->>G: renew, or on 404 adopt by clientState else create and bell before the row write
    E->>R: conditional write expiry or new subscriptionId, keep deltaLink
  end
  Note over E: after stored expiry passes, write subscriptionState failed
```

**Today** there is no subscription-stream consumer and no hourly renewer; the only stream consumer is the profile-purge stream handler (section 5). The only schedules are the catch-up sweep, whose schedule, dedupe and Sync Now behaviour are owned by [docs/ops.md](ops.md), and the hourly stuck-purge alarm (section 5). `postOnedriveLifecycleEndpoint` in `packages/api/src/onedrive-lifecycle.ts` handles lifecycle notifications: `reauthorizationRequired` forces a grant refresh, calls reauthorize, and falls back to `registerGraphSubscription` after deleting the subscription; `subscriptionRemoved` calls `markReconnectRequired` for the whole user. `registerGraphSubscription` creates `/drives/{driveId}/root` with `clientState: userId` and a 4230-minute expiry, returns a boolean and discards the subscription id; connect creates no subscription, so it is reached only from the reauthorization fallback. Lifecycle semantics are owned by [docs/authentication.md](authentication.md#subscription-lifecycle-notifications). The registry table and both indexes exist on `main`; the registry item schema exists in `packages/contracts/src/subscription-registry.ts` (petroglyph-n20i.18, contract only) and no subscribe action, renewer or webhook lookup consumes it yet (petroglyph-n20i.3, petroglyph-n20i.12, petroglyph-y5bm.3). Not yet implemented: petroglyph-n20i.3 (the subscription queue and subscribe action), petroglyph-n20i.9 (the ordered source-root change action), petroglyph-n20i.12 (the hourly renewer). Tests: `packages/api/src/onedrive-lifecycle.test.ts` "marks the user as reconnect_required for subscriptionRemoved events" and "falls back to DELETE + recreate and marks connected when Graph reauthorize returns 308"; `packages/infra/src/graph-subscriptions-table.integration.test.ts` "resolves a notification that names only its subscriptionId to the profile".

## 7. Connection status — OneDriveStatus on main

```mermaid
stateDiagram-v2
  [*] --> never_connected
  never_connected --> connected_no_profile: connect writes the vault and marks the user connected
  connected_no_profile --> connected: first profile is created
  connected --> connected_no_profile: last profile is deleted
  never_connected --> reconnect_required: vault row or user record needs reconnect
  connected_no_profile --> reconnect_required: grant invalid or lifecycle requires reconnect
  connected --> reconnect_required: grant invalid or lifecycle requires reconnect
  reconnect_required --> connected: re-consent, then status follows the profile list
```

**Today** `oneDriveStatusSchema` in `packages/contracts/src/operations/get-status.operation.ts` has `connected`, `connected_no_profile`, `never_connected`, `reconnect_required`; there is no `disconnected` variant. `getStatusEndpoint` in `packages/api/src/status.ts` reads `token_vaults` (through `readConnection`) and `users` (`oneDriveStatus`), and reads profiles through `listProfiles` with `includeDeleted: true` only when a connection is live: when only soft-deleted profiles remain it answers `410`, and otherwise it chooses between `connected` and `connected_no_profile`. `/status` semantics are owned by [docs/authentication.md](authentication.md#get-status--session-status-check). The settled design also derives `reconnect_required` from profile failure rows when every live profile is `failed`; that depends on the registry writers (not yet implemented: petroglyph-n20i.12 (the hourly renewer)). Tests: `packages/api/src/status.test.ts` "reports connected_no_profile for a live connection with no profile", "reports connected for a live connection with a profile in the profile list", "does not read the profiles table when the user is not connected".

## 8. Subscription lifecycle

```mermaid
stateDiagram-v2
  [*] --> pending: profile created or source root changed
  pending --> active: subscription created or adopted by clientState
  pending --> failed: three attempts failed, profile written failed and message dead-lettered
  failed --> active: retry accepted or renewer recreates the subscription
  active --> active: hourly renewal moves the expiry forward
  active --> active: reauthorizationRequired renews or recreates immediately
  active --> failed: stored expiry passed without renewal, or subscriptionRemoved for this profile
  active --> removed: profile soft-deleted
  pending --> removed: profile soft-deleted
  failed --> removed: profile soft-deleted
  removed --> [*]
```

`pending` means intent is stored before a Graph call. `active` means a subscription exists and the registry row names it. `failed` means creation failed three times, the stored expiry passed without renewal, or Graph sent `subscriptionRemoved` for this one profile — not a broken connection. `removed` means the profile was soft-deleted. A Graph subscription lives at most 4230 minutes (about 70.5 hours); the renewer runs hourly against a 24-hour horizon, so a healthy row costs one Graph call per 70.5 hours. A stale walk token answered `410` is the walk's reset problem, not a subscription transition.

**Today** no code writes a registry row, `pending`, `failed` or `removed` state. A subscription is created only by `registerGraphSubscription` from the reauthorization fallback, with `clientState: userId`, a drive-root resource and no stored id; `processLifecycleNotification` in `onedrive-lifecycle.ts` marks the user `reconnect_required` on `subscriptionRemoved`. Not yet implemented: petroglyph-n20i.3 (the subscription queue and subscribe action), petroglyph-n20i.12 (the hourly renewer), petroglyph-y5bm.3 (the webhook receiver). Tests: `packages/api/src/onedrive-lifecycle.test.ts` "marks the user as reconnect_required for subscriptionRemoved events" and "returns 202 after subscriptionRemoved work finishes".

## Invariants

1. **Connect authorises only.** `POST /onedrive/connect` writes the vault, deletes the legacy row and marks the user connected; it creates no profile and no subscription. **Holds today.** `connectOnedriveEndpoint` in `packages/api/src/onedrive-connect.ts`; tests `packages/api/src/onedrive-connect.test.ts` "registers no Graph subscription and reaches no Graph endpoint" and "writes no SyncProfile row for a user who has none".
2. **One writer per fact** — see the table. The token vault is the only OneDrive grant store, connection status lives in `users`, profile rows hold desired profile state, the registry holds Graph state, and staging holds staged content and change order. **Holds today** for the token vault, status and change order; registry adapter writers are not built. `OAuthTokenResolver` (`packages/core/src/tokens/token-resolver.ts`), `getStatusEndpoint` (`packages/api/src/status.ts`), `DynamoDBStagedChangeLog` (`packages/staging-contracts/src/change-log-ddb.ts`); tests `packages/api/src/onedrive-lifecycle.test.ts` "writes no rotated token to the legacy refresh_tokens table" and `packages/staging-contracts/src/change-log-ddb.test.ts` "writes the row and its dedupe marker in one transaction, under the padded seq key".
3. **One subscription per profile, never shared, and no reconciler or sweep.** Two profiles on one root hold two subscriptions and two delta cursors; the profile row is the only desired state. **Partly implemented:** petroglyph-n20i.11 landed — one delta cursor per profile keyed `profileId` in `delta_tokens`. **Not yet implemented:** petroglyph-n20i.3 (the subscription queue and subscribe action), petroglyph-n20i.9 (the ordered source-root change action), petroglyph-n20i.12 (the hourly renewer). Today only the reauthorization fallback `registerGraphSubscription` (`packages/api/src/onedrive-lifecycle.ts`) creates a drive-root subscription and stores no id.
4. **The registry is keyed `(profileId, provider)` and holds all Graph state; the profile row holds none.** **Holds today** for the table and the profile schema; adapter reads and writes are pending petroglyph-n20i.3 (the subscription queue and subscribe action) and petroglyph-n20i.12 (the hourly renewer). `syncProfileSchema` (`packages/core/src/sync-profile.ts`), `packages/infra/dynamodb.tf`; tests `packages/infra/src/graph-subscriptions-table.integration.test.ts` "holds one registry row per profile and provider" and "returns only the subscriptions expiring inside the renewal horizon".
5. **Destination and delivery cursor are client state in the vault; the server holds neither, and the plugin refuses a destination inside the profile's source root.** **Partly implemented:** petroglyph-n20i.5 landed — `syncProfileSchema` (`packages/core/src/sync-profile.ts`) carries no destination, the profile contracts neither accept nor return one, and the plugin holds each profile's destination in `PluginData.profileDestinations` (`packages/plugin/src/main.ts`). Not yet implemented: petroglyph-n20i.14 (plugin holds the cursor and written-file record in the vault), petroglyph-n20i.15 (plugin refuses to write inside the profile's own source root).
6. **There is no server-side active profile; every profile-scoped route names its profile.** **Holds today.** `createFilesRouter` (`packages/staging-delivery/src/app.ts`) serves `/profiles/{id}/files` and `/profiles/{id}/files/{itemId}` by the path id, `/status` answers 410 when no live profile remains, and `createSyncTriggerEndpoint` names the path profile. `createProfileEndpoint`, `putProfileEndpoint` and `deleteProfileEndpoint` in `packages/api` never read or write an active flag or touch sibling profiles; the plugin holds the local selection in `PluginData.activeProfileId` (`packages/plugin/src/main.ts`). A disabled profile answers `409 profile_inactive`, never an empty feed.
7. **A soft-deleted profile answers flat `410 Gone` `{ "error": "This profile has been deleted." }` on every profile-scoped route; `410` means stop, never prune; a walk in flight stops and staged writes are conditional on `deletedAt` absent.** **Implemented:** petroglyph-n20i.6 landed — `deleteProfileEndpoint` sets `deletedAt` and answers `200`, a repeat delete is a `200` no-op, `listProfiles` excludes deleted rows while `getProfile` returns them, every mutation is conditional on `attribute_not_exists(deletedAt)`, and the profile-scoped files, download, sync-trigger and `/status` routes answer `410`. Petroglyph-n20i.7 and petroglyph-n20i.7.6 landed — the `sync_profiles` stream (`NEW_AND_OLD_IMAGES`) drives the profile-purge stream handler, which enqueues purge messages for a worker that batch-deletes staged data and writes `purgedAt`; the dispatch liveness guard (`LIVE_PROFILE_CONDITION`) and `profileId-index` GSI with dispatch env and IAM close the staged-write window. Petroglyph-n20i.23 landed — the SQS purge handoff carries continuations, batch-deletes with `DeleteObjects` and `BatchWriteItem`, and redrives to the DLQ after `maxReceiveCount = 3`; the 1000-retry stream handoff is gone. Petroglyph-n20i.14 stops the plugin on `410` and it never deletes vault files. Petroglyph-4was landed — the hourly stuck-purge alarm scans `sync_profiles` and publishes the `StuckPurgeProfiles` metric to a metric-only CloudWatch alarm that notifies nobody by accepted decision. Petroglyph-n20i.8 landed — each walk page and the continuation send re-read the profile row strongly, a deleted profile stops cleanly with no cursor write, and every staged write is conditional on `deletedAt` absent. A delete between the final re-read and the SQS send can leave at most one no-op continuation bell, whose invocation re-checks liveness before fetching and writes nothing.
8. **The change log is append-only per profile with monotonic `seq`; a redelivery appends nothing and burns its `seq`; a restage appends a new `seq`; the feed serves `seq` order and advances past delete rows without serving them.** **Holds today.** `DynamoDBStagedChangeLog` (`packages/staging-contracts/src/change-log-ddb.ts`), `applyStaged` and `applyDeleted` (`packages/staging-consumer/src/index-apply.ts`), `buildFeed` (`packages/staging-delivery/src/feed.ts`); tests `packages/staging-contracts/src/change-log-ddb.integration.test.ts` "orders by seq, not by itemId, across a page that crosses the single-digit boundary", "a redelivered change appends no second row and burns the allocated seq", "a re-staged item with a new eTag appends a new seq, so a cursor behind it sees it again"; `packages/staging-delivery/src/feed.test.ts` "advances the cursor past delete rows without serving them".
9. **The client cursor is opaque `{profileId, seq}`; no provider token or `deltaLink` reaches a client; `/files` is scoped to the caller's JWT `userId` and an owned profile.** **Holds today.** `encodeFeedCursor` and `decodeFeedCursor` (`packages/staging-delivery/src/cursor.ts`), `createFilesRouter` (`packages/staging-delivery/src/app.ts`); tests `packages/staging-delivery/src/cursor.test.ts` "round-trips an opaque cursor token carrying the log seq", `packages/staging-delivery/src/app.test.ts` "rejects a cursor bound to a profile the user does not own (auth scoping)", "rejects a cursor from the old itemId-watermark format, so the client resets once"; `packages/staging-delivery/src/delivery.integration.test.ts` "advances past a delete row without serving it or leaking a provider token".
10. **A page's events and its new `deltaLink` commit in one conditional transaction; page size is capped at 100 items and the continuation bell is enqueued before the commit; a deferred row holds only a terminal `deltaLink`.** **Partly implemented:** petroglyph-n20i.11 landed — the cursor is one row per `profileId` in `delta_tokens` (`DynamoDBDeltaCursorStore`), a deferred walk leaves the row at its last terminal `deltaLink`, and the continuation bell carries the `@odata.nextLink` resume link for that profile. Not yet implemented: petroglyph-n20i.10 (commit a page and its deltaLink in one conditional transaction, 100-item page cap). Today `walkDelta` writes the terminal cursor after landing page events with no transaction across events and token; `walkDelta` budgets 20 pages or 180 s.
11. **The plugin skips a download only when the entry's `eTag` and the recorded vault path both match and the vault file exists; a feed entry carries `eTag`.** **Holds today.** `writeFeedEntry` (`packages/plugin/src/main.ts`), `FeedEntry` and `buildFeed` (`packages/staging-delivery/src/feed.ts`); tests `packages/plugin/src/main.test.ts` "skips an item whose version and recorded path the vault already holds", "downloads and writes when the recorded path differs from the path the entry resolves to", "downloads and writes when the recorded path matches but the vault file is absent"; `packages/staging-delivery/src/feed.test.ts` "projects the record's version onto the entry".
12. **A sync drain writes only inside the vault and never deletes a vault file; removing vault files is an explicit opt-in on the deleting device only.** **Holds today** for writes inside the vault and no drain deleting; the opt-in removal is not implemented (petroglyph-n20i.14 (plugin state in the vault)). `vaultPathsFor` and `resolveVaultRoot` (`packages/plugin/src/feed.ts`), `drainFilesFeed` (`packages/plugin/src/main.ts`); tests `packages/plugin/src/feed.test.ts` "rejects a relative path that climbs out of the vault", `packages/plugin/src/main.test.ts` "writes nothing when the destination escapes the vault" and "writes nothing for a feed entry whose relative path escapes the vault".
13. **The epoch-reset rule: when `firstSeq > cursor + 1`, the log restarted in a new epoch, so the client replays from the beginning and prunes by replay instead of reading a truncated log as every file deleted.** **Not yet implemented; no owner bead.** Today the change log has no epoch and no `firstSeq` read; a source-root change leaves staged rows and change log intact (`putProfileEndpoint` logs a warning only), and the client restarts only after a `400` cursor rejection (`drainFilesFeed` in `packages/plugin/src/main.ts`).
14. **A missed notification is a latency bug, never a data-loss bug: the catch-up sweep and the plugin poll are independent backstops.** **Holds today.** `createScheduledSweep` (`packages/ingest-onedrive/src/catch-up.ts`), `startSyncPolling` (`packages/plugin/src/main.ts`); tests `packages/ingest-onedrive/src/catch-up.test.ts` "enqueues one bell per healthy connection" and `packages/plugin/src/main.test.ts` "starts sync polling when oneDrive is connected on load". The sweep schedule, Sync Now and dedupe are owned by [docs/ops.md](ops.md).
