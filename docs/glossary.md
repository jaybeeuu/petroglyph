# Glossary

Canonical vocabulary for the Petroglyph sync redesign. Use these terms consistently in plans,
beads, docs, PRs, and new code — a synonym invented in one place is a concept invented in two.
For how these terms behave in the flow, see [sync-lifecycle.md](sync-lifecycle.md).

## Two auth layers, never conflated

- **Identity (layer 1)** — user ↔ Petroglyph. GitHub login and JWT verification, the `GET /status`
  session surface. Deferred and orthogonal to the sync redesign.
- **Delegation (layer 2)** — Petroglyph ↔ provider. The OAuth grant that lets Petroglyph act on a
  user's behalf, its refresh lifecycle, and the Graph calls it authorises.

## Terms

| Term                   | Definition                                                                                                                                                                                                                                    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **User**               | A Petroglyph account holder; the layer-1 identity.                                                                                                                                                                                            | `userId` is the JWT `sub` (e.g. `github\|12345`). Internal to Petroglyph — **not** a provider account identifier. Old code misnamed it `tokenHash`.                                                                                                                                                                                                                                                                                                                                   |
| **Provider**           | A file source Petroglyph can act on a user's behalf against (today: OneDrive; future: GDrive/Dropbox).                                                                                                                                        | Stable string identifier (`onedrive`); appears as the `source` URI prefix.                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Connection**         | A user's authorised grant against one provider ("jay's authorised Microsoft account").                                                                                                                                                        | One per `(userId, provider)` today. Owns the OAuth token lifecycle and `reconnectRequired`; its existence means connect completed. Revisit trigger: multi-account-per-provider would promote it to a `connectionId` entity that profiles reference.                                                                                                                                                                                                                                   |
| **Profile**            | A sync job: source provider + source directory, running over one connection, with `enabled`.                                                                                                                                                  | Keyed `profileId` (`{profileId, userId, source, enabled, config?}`); emits events with `source: onedrive://profiles/<profileId>`. Multiple profiles share one connection's tokens.                                                                                                                                                                                                                                                                                                    |
| **Source folder path** | The provider folder a profile syncs from, stored as `sourceFolderPath`.                                                                                                                                                                       | Stored in canonical form — no leading or trailing slash, no repeated slashes (`/notes/a/` → `notes/a`). `/` is the whole drive, `""` is rejected; a leading slash can never match a delta `relativePath`, which is always relative to the drive root.                                                                                                                                                                                                                                 |
| **Destination**        | The vault folder a profile syncs into, held per profile in the plugin's data file as `profileDestinations`.                                                                                                                                   | Plugin state, not profile state: the API neither accepts nor returns one, so devices can write into different folders. Only `createProfile`, `editProfile` and a device-confirmed `deleteProfile` write it, never a profile list read.                                                                                                                                                                                                                                                |
| **Grant**              | The OAuth credential (access + refresh + expiry) held for a connection.                                                                                                                                                                       | Microsoft rotates refresh tokens on **every** refresh — a rotated-out copy is dead (`invalid_grant`). Tokens are keyed by connection, never per profile.                                                                                                                                                                                                                                                                                                                              |
| **Delta cursor**       | The read position one profile's Graph delta walk resumes from: the terminal `@odata.deltaLink` on that profile's row in `delta_tokens`. A deferred walk leaves the row untouched; the continuation bell carries its resume `@odata.nextLink`. | Keyed `profileId`, never by connection: a cursor belongs to the walk that advanced it, so a shared row would carry one profile past another's changes. A stored cursor always names a finished walk; if a continuation message is lost, the next nudge restarts from the last terminal cursor and re-walks already landed pages, which the event log dedupes. A row left by the retired legacy sync worker may carry a `deltaToken` attribute; it is **not** a cursor and is ignored. |
| **Change log**         | The append-only record of every stage and every delete for a sync unit, in `seq` order.                                                                                                                                                       | Owns the order the `/files` feed serves. A re-staged item appends a new row, so a client behind the cursor is served it again. A delete row advances the cursor and is not served, because removing a vault file is still undecided.                                                                                                                                                                                                                                                  |
| **Seq**                | One change's monotonic position in a sync unit's change log.                                                                                                                                                                                  | Allocated from a per-profile counter, so a late or retried change always lands last. A redelivery reuses its change id, appends no row, and burns the allocated `seq`; readers ask for `seq > cursor`, so gaps are expected. The feed cursor is the last `seq` a client read.                                                                                                                                                                                                         |
| **Sync unit**          | Whatever one change log and one `seq` series belong to.                                                                                                                                                                                       | A profile today; every row also carries `subscriptionId`, so the unit can become a subscription later as a key change.                                                                                                                                                                                                                                                                                                                                                                |

## Sentence checks

- A **user** holds a **connection** to a **provider**; the connection owns the **grant**.
- A **profile** is a scheduled job over one connection; it never holds tokens.
- A **profile** is a **sync unit**, so it owns one **change log**; the provider's delta token is never a client cursor.
- A **connection with no profile** is a valid state: it syncs nothing, and `GET /status` reports
  `connected_no_profile`. Connect never creates a profile, because only the user knows which folder
  maps to which vault path.
- `userId` is Petroglyph-internal; a provider account id is a different namespace.

## Profile selection

There is no server-side active profile. The server never guesses which profile a request means:
every files and sync request names its profile in the path — `GET /profiles/{id}/files`,
`GET /profiles/{id}/files/{itemId}`, `POST /profiles/{id}/sync-trigger` — so the server resolves the
named row. The plugin holds the profile this device uses in its own data (`activeProfileId`), and
each device can select a different profile; that choice is never sent to the server.

`enabled` is the only profile gate on the server: the adapter's delta walk runs every enabled
profile, and the delivery feed serves an enabled profile. A profile request answer separates the
cases a client must tell apart:

- an unknown profile, or one the caller does not own, answers `404`
- a profile carrying `deletedAt` answers `410 profile_deleted`, from the moment the field is written
- a disabled profile answers `409 profile_inactive` on the list and sync-trigger, and `404` on the
  download

A deleted profile is absent from `GET /profiles` but still readable at `GET /profiles/:id`, which
returns it with `deletedAt` set. That asymmetry is deliberate: a profile-scoped route resolves the
row so it can answer `410`, and a read that hid the row would turn every `410` into a `404`.

`410` is not an empty page, and neither is `409`. A client that pruned on an empty feed would delete
every file it had written for a profile that is gone or disabled, so neither may look empty.

## Keyed-by facts

- **Token vault keyed `(userId, provider)` = connection.** The credentialed unit is the
  user × provider grant, so `reconnectRequired` is grant-level — all profiles on a connection
  fast-fail together. Per-profile token copies would rot under Microsoft's refresh-token rotation. The vault is the only writer of a grant: a second copy goes stale on the first rotation, answers `invalid_grant`, and forces a reconnect.
- **Events are per profile** (`onedrive://profiles/<profileId>`) — events are per job, tokens per
  connection.
- **Subscription registry keyed `(profileId, provider)` = one Graph subscription per profile.** It is
  the only record of that subscription — root, folder `itemId`, `subscriptionId`, `deltaLink`,
  `clientState` secret, `expiry` and state — so the profile row holds no Graph state. Its shape is
  `subscriptionRegistryItemSchema` (`@petroglyph/contracts`), a union on `subscriptionState` over
  `pending`, `active` and `failed`; only an `active` row must carry `subscriptionId`,
  `clientStateSecret` and `expiry`. A **stale** subscription is not a state — a delta token rejected
  with `410` belongs to the walk — and a **removed** subscription is a deleted row. Both indexes
  project ALL because a notification names a `subscriptionId` and nothing else, and the renewer
  reads a time window; either lookup returns `root` and `clientState`, so a recreate needs no
  profile read.
- **`reconnectRequired` is sticky** until `/onedrive/connect` rewrites the tokens, and
  `resolveAccessToken` never returns an expired token.

A profile's `sourceFolderPath` is stored canonically (see the table). The walker
matches it as a raw prefix — `relativePath === rootPath || relativePath.startsWith(rootPath + "/")`
— with `/` special-cased as whole-drive, so an unnormalised value silently matches
nothing.
