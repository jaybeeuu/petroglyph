# API conventions

The response envelope, decided 2026-11-05 (`petroglyph-m0jc.1`). Applies to every
route on the Petroglyph API, including the staging delivery surface
(`/profiles/{id}/files`).

## Payloads are flat

A successful response body **is** the resource, with no `data` wrapper. No
standard exists for success envelopes, so the shape that needs the least
translation wins: the contracts package gives each operation an exact response
schema, so nesting would relocate the same information.

```json
GET  /profiles                                        [ { "profileId": "3f2a9c1e-6b7d-4c8e-9a1b-2d3e4f5a6b7c", "enabled": true } ]
GET  /profiles/3f2a9c1e-6b7d-4c8e-9a1b-2d3e4f5a6b7c   { "profileId": "3f2a9c1e-6b7d-4c8e-9a1b-2d3e4f5a6b7c", "enabled": true }
GET  /profiles/{id}/files?after=7   { "files": [ … ], "nextToken": "eyJwcm9maWxl…" }
```

## Collections carry an opaque continuation token

`{ <resources>: [ … ], nextToken: string | null }`. The profile files feed resumes
with `?after=<seq>`, where `seq` is the change-log sequence the client read last;
the response `nextToken` is the opaque cursor carrying that same seq, and a client
may send it back verbatim as `after`. Never parse the opaque cursor, never derive
it.

For the `/files` feed the token carries the last `seq` the client read from the staging
change log, not a provider token and not an `itemId`. Three consequences follow:

- A re-staged file appends a new `seq`, so a client behind that `seq` is served the
  file again. A deleted file advances the token without being served.
- No response returns a OneDrive `deltaLink`, a `nextLink`, or an item `eTag` as a
  cursor. A server-side delta reset therefore leaves every client token valid.
- A token this release cannot decode, including one minted before the change log,
  answers `400` with `Invalid files cursor`. The client restarts the drain once
  from the head; the reset happens once and no client migrates.

## `meta` is reserved

`meta` is for cross-cutting data only — request correlation, deprecation notices.
It is never used to carry payload, and a payload key may not be named `meta`.

```json
{ "files": [ … ], "nextToken": null, "meta": { "requestId": "01J…" } }
```

## Requests are validated from the contract

Each operation declares its own `params`, `query` and `body` zod schemas in
`packages/contracts/src/operations/`. `defineEndpoint`
(`@petroglyph/contracts/hono`) runs them before the handler and passes the
parsed `{ params, query, body }`; no handler parses `c.req` to validate. A
rejected request answers `400` with the operation's own body — the flat
`{ "error": "…", "details": [ … ] }` the hand-written routes already used, not
the nested `invalid_request` envelope below.

Two consequences are worth knowing:

- Validation runs before the handler, so a malformed request against a resource
  that does not exist answers `400`, not `404`. A `400` is not proof the
  resource exists.
- A body is parsed whatever the `Content-Type` header says. Hono's `"json"`
  target validates `{}` when the header is absent, which drops a body the caller
  did send, and it lets malformed JSON escape as plain text instead of a JSON
  rejection. Reading the body directly keeps the answer the route gave before it
  had a schema.

Coverage is partial. Seven operations declare request schemas: `createProfile`,
`putProfile`, `connectOnedrive`, `postProfileSyncTrigger`, `resetSync`,
`listFiles` (path parameters and the `after`/`limit` query) and `getFile`.
`getProfile` and `deleteProfile` still read their path id without a schema.
`/auth/url` (`returnUri`), `/auth/callback` (`code`, `state`),
`/onedrive/connect` (`GET`: `code`, `state`, `error`, `error_description`),
`/onedrive/auth-url` (`harnessCallbackUri`) and `/onedrive/lifecycle`
(`validationToken`) still hand-parse their query, while `/auth/refresh` and
`/onedrive/lifecycle` hand-parse their body — the generated spec omits those
parameters and bodies to match.

The named profile answers before the `/profiles/{id}/files` query schema runs, so
a deleted profile still answers `410`—and a disabled profile `409`—even when the
query is malformed; the handler then reads the validated `after`/`limit` values.
The feed `limit` defaults to 25 and is capped at 100, and an unknown query key is
rejected rather than stripped.

## Responses are validated from the contract

Each operation declares the bodies it answers with in `responses`, keyed by HTTP
status. `defineEndpoint` holds the handler's response to the schema declared for
that status, after the handler ran. All 18 operations declare `responses` today.
Only a status that writes a body is declared: a 302 redirect, a delete's 200 and
the profile sync reset's 200 carry none, so a schema for them would describe
something the handler never writes.

One switch decides what a body that violates its schema is allowed to do:
`responseValidationMode()`, in
`packages/contracts/src/response-validation.ts`.

- `log` — a deployed runtime. The mismatch is logged and the handler's response
  reaches the caller untouched.
- `report` — tests, and every environment that is not a deployed runtime. The
  route answers `500` with `code: "response_contract_mismatch"` and the zod
  issues as `details`, so the bug fails the run that caused it.

A deployed runtime is `NODE_ENV === "production"`, or a Lambda runtime.
`packages/infra/lambda_api.tf` passes only resource names, so the deployed API
function sets no `NODE_ENV`; `AWS_LAMBDA_FUNCTION_NAME` is the signal that
actually holds in production. A preview or staging function therefore logs as
well, and `pnpm test` is the only place a mismatch is reported.

**A contract breach must never turn a working request into a 500 for a user.**
That is the whole reason for the switch. The body is already what the caller
asked for and only its schema is wrong, so the report belongs in the run that
introduced it. `response_contract_mismatch` is absent from the table below
because it never reaches a client.

A new operation must declare `responses`. The registry does not require it, so an
operation that omits it skips response validation and appears in the generated
spec with no response schema.

## Errors are structured

```json
{ "error": { "code": "reconnect_required", "message": "…", "details": [ … ] } }
```

- `code` — stable, machine-readable, snake_case. **This is what clients branch
  on**, not the HTTP status alone and never the prose.
- `message` — human-readable, safe to show a user. Never echo provider internals
  (a Graph error body, an upstream stack); log those instead.
- `details` — present only for request-validation failures, carrying the zod
  issues. Absent otherwise.

Codes in use:

| code                 | status | meaning                                              |
| -------------------- | ------ | ---------------------------------------------------- |
| `unauthorized`       | 401    | missing or invalid credentials                       |
| `invalid_request`    | 400    | body/query/params failed validation (with `details`) |
| `not_found`          | 404    | no such resource, or not visible to this user        |
| `conflict`           | 409    | the request contradicts current state                |
| `no_connection`      | 409    | no stored connection for this user/provider          |
| `reconnect_required` | 409    | the grant is dead; a human must reconnect            |
| `profile_inactive`   | 409    | the profile is disabled; cannot be walked or served  |
| `profile_deleted`    | 410    | the profile is soft-deleted; stop, never prune       |
| `provider_error`     | 502    | the upstream provider failed                         |

The `unauthorized` row is the target, not what ships today. The shared JWT middleware
(`packages/api/src/auth-middleware.ts`) still emits the pre-conventions shape:
`{ "error": "UNAUTHORIZED" }` — flat, and `SCREAMING_SNAKE` rather than a snake_case `code`.
Every JWT-protected route inherits it, including routes that otherwise follow this envelope,
so a client must branch on the 401 status until that middleware returns
`{ "error": { "code": "unauthorized", "message": … } }`.

`profile_deleted` reaches a client from the profile-scoped files and sync-trigger routes. `PUT /profiles/:id`,
`POST /profiles/:id/sync/reset` and `GET /status` answer `410` with the legacy flat
`{ "error": "This profile has been deleted." }` for a deleted profile instead, so branch on the status there
until those routes return the envelope. `POST /profiles/:id/sync/reset` also
answers `404` for an unknown or not-owned profile; unlike the feed and trigger,
it allows a disabled profile because it only clears that profile's server state.

`POST /profiles/:id/sync-trigger` and `GET /profiles/:id/files` answer `409` with structured
`profile_inactive` when the named profile is disabled. The trigger enqueues nothing and the feed
serves no empty page, and neither falls back to another profile on the connection. The plugin
stops a disabled profile's sync without pruning vault files or clearing its stored cursor. A live Sync Now
bell carries the requested `profileId`, and its FIFO dedupe identity includes that id, so triggers
for two profiles on one connection do not collapse.

### Deleted-profile `/status` contract

`GET /status` answers `410` with the flat `{ "error": "This profile has been deleted." }` when all of
these hold:

- the caller has a live OneDrive connection (neither `never_connected` nor `reconnect_required`),
- the profile store contains at least one soft-deleted profile, and
- no live profile remains for the caller.

The status read asks the profile store with `includeDeleted: true`, so it distinguishes a deleted
profile from a user who never created one. When a live profile remains beside a deleted one, `/status`
answers `200` and reports `connected` as normal. When no connection exists, or the grant requires
reconnect, `/status` answers `200` with `never_connected` or `reconnect_required` without reading the
profile store.

The `410` persists after the purge completes. The profile row is retained with `deletedAt` (and later
`purgedAt`), so `/status` keeps answering `410` rather than changing to `connected_no_profile`.

This is RFC 9457-compatible in spirit (`code` ≈ `type`, `message` ≈ `title`).
Moving to `application/problem+json` later is mechanical, and worth doing only if
a third-party consumer appears.

## Notes

- HTTP status stays the primary signal; `code` disambiguates _within_ a status
  (two 409s above are very different situations for a client).
- A `SettingTab`-style human-facing client should surface `message`; a sync client
  should branch on `code`.
