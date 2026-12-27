# Authentication & Identity

This document describes how authentication and identity work across Petroglyph — covering the plugin's login session, OneDrive access, and how both are managed throughout the application lifecycle.

---

## Overview

There are three distinct auth surfaces:

| Surface                      | Protocol                        | Purpose                                                          |
| ---------------------------- | ------------------------------- | ---------------------------------------------------------------- |
| **Plugin → Cloud API**       | GitHub OAuth + internal JWT     | User identity and session management                             |
| **Cloud Service → OneDrive** | Microsoft OAuth 2.0 (delegated) | Reading files from OneDrive via Microsoft Graph                  |
| **Sync Profiles**            | —                               | Per-user configuration stored in DynamoDB, shared across devices |

These surfaces are intentionally decoupled. Logging in with GitHub does not grant OneDrive access; connecting OneDrive is a separate step. This separation makes it straightforward to add other source providers (Dropbox, Google Drive) or other identity providers (Microsoft, email) in future phases.

---

## 1. Plugin Login — GitHub OAuth

The plugin uses GitHub as an identity provider to authenticate the user against the cloud API. The GitHub token is used only to verify identity; the cloud API owns the session from that point on.

### Flow

```mermaid
sequenceDiagram
    participant Plugin
    participant CloudAPI as Cloud API
    participant DynamoDB
    participant GitHub
    participant Browser

    Plugin->>CloudAPI: GET /auth/url?returnUri=obsidian://...
    CloudAPI->>DynamoDB: store { state (UUID), returnUri, TTL 10 min }
    CloudAPI-->>Plugin: { url: "github.com/login/oauth/authorize?...&state=..." }

    Plugin->>Browser: open GitHub OAuth URL
    Browser->>GitHub: load authorisation page
    Note over GitHub: user reviews scope<br/>and clicks "Authorise"
    GitHub-->>CloudAPI: redirect browser to GET /auth/callback?code=xxx&state=xxx
    CloudAPI->>DynamoDB: lookup + delete state (one-time-use)
    DynamoDB-->>CloudAPI: { returnUri, ttl }
    CloudAPI->>GitHub: POST /login/oauth/access_token { code }
    GitHub-->>CloudAPI: access_token
    CloudAPI->>GitHub: GET /api.github.com/user
    GitHub-->>CloudAPI: { id, login }
    Note over CloudAPI: upsert user record<br/>issue JWT (1 h) + refresh token (90 d)
    CloudAPI-->>Browser: 302 Location: obsidian://...?jwt=...&refreshToken=...&username=...
    Browser->>Plugin: open obsidian://...?jwt=...&refreshToken=...&username=...

    Note over Plugin: Obsidian URI handler fires<br/>store jwt, refreshToken, username<br/>via Obsidian saveData API
```

1. Plugin calls `GET /auth/url?returnUri=<obsidian-uri>` to obtain the GitHub OAuth authorisation URL.
2. User grants consent on GitHub.
3. GitHub redirects the browser directly to `GET /auth/callback?code=...&state=...` on the cloud API.
4. Cloud API validates the state token against DynamoDB and **deletes it immediately** (making it one-time-use) before proceeding with the code exchange.
5. `GET /auth/url` requires a non-empty `returnUri` query parameter. The API returns `400` if it is missing or empty, and stores the value alongside the one-time OAuth state record in DynamoDB so the auth round-trip keeps the caller's intended return target bound to server-side state.
6. Cloud API exchanges the code for a GitHub access token, calls `GET /api.github.com/user` to retrieve the user's GitHub ID and username, and returns **502** if a GitHub call fails.
7. Cloud API creates (or looks up) the user record in DynamoDB, discards the GitHub token, and issues:

- A short-lived **JWT** (RS256, TTL 1 hour, claims: `iss=petroglyph-api`, `aud=petroglyph-plugin`, `sub=<userId>`, `username=<githubLogin>`).
- A long-lived **refresh token** (opaque UUID, stored as **SHA-256 hash** in DynamoDB, TTL ~90 days).

8. Cloud API returns a `302` redirect to `${returnUri}?jwt=...&refreshToken=...&username=...`, using the `returnUri` loaded from the DynamoDB state item rather than any client-supplied callback input.
9. Obsidian's URI handler fires, and the plugin stores `jwt`, `refreshToken`, and `username` via Obsidian's `saveData` API (written to the plugin's local data file — not `localStorage`).

### Session Lifecycle

GitHub OAuth App tokens do not expire — they stay valid until the user revokes access in their GitHub settings. The GitHub token is used only to verify identity and is **discarded immediately** after step 6 above; it is never stored.

What the service manages is its own session:

- All API calls include the JWT as a Bearer token.
- When the JWT expires (~1 hour), the plugin calls `POST /auth/refresh` with the refresh token to get a new JWT + new refresh token.
- Refresh tokens **rotate on use**: each refresh issues a new token and invalidates the previous one. A reused superseded token indicates a replay attack and immediately invalidates all active sessions for the user.
- Refresh tokens are stored hashed in DynamoDB with a TTL attribute; DynamoDB TTL handles expiry cleanup.
- When the cloud API refresh token expires, the plugin surfaces a "Re-connect your account" prompt on next open and re-initiates the GitHub OAuth flow.

### Client-Side JWT Auto-Refresh

Rather than waiting for an API call to fail with `401`, the plugin schedules a proactive refresh before the JWT expires.

**Scheduling**

On `onload` (and again after every successful refresh), the plugin decodes the JWT payload (base64, validated at runtime), reads the `exp` claim, and schedules a `window.setTimeout` to fire **5 minutes before expiry**. The delay is clamped to a minimum of `0` ms so that a token that is already within 5 minutes of expiry refreshes immediately.

On `onunload` the timer is cancelled.

**`POST /auth/refresh` contract**

|                          | Shape                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Request body             | `{ "refreshToken": "<opaque-uuid>" }`                                                                                   |
| Success response (`200`) | `{ "jwt": "<new-jwt>", "refreshToken": "<new-opaque-uuid>" }`                                                           |
| Failure response         | `400` (missing or non-string `refreshToken`), `401` (token invalid / expired / reuse detected), or `5xx` (server error) |

On success the plugin calls `setCredentials` with the new `jwt` and `refreshToken`, persists them via `saveData`, and reschedules the next refresh timer.

**Failure behaviour**

If the refresh request returns a non-`2xx` status, or if the response body is malformed (e.g. missing `jwt` field), the plugin **silently discards the error and does not reschedule**. The session expires naturally; the next API call will return `401` and the plugin will surface the "Re-connect your account" prompt at that point.

**Server-side `POST /auth/refresh` flow**

1. Validates the request body: `refreshToken` must be present and a string; returns `400` otherwise.
2. SHA-256 hashes the token and looks it up in DynamoDB `refresh_tokens` by hash. Returns `401` if not found.
3. Validates the record: `type` must be `refresh_token` and `ttl` must be in the future. Returns `401` otherwise.
4. Atomically marks the token as superseded using a DynamoDB `UpdateItem` with a `ConditionExpression` (`superseded = false OR attribute_not_exists(superseded)`). This prevents a TOCTOU race where two concurrent requests using the same token could both pass the earlier checks.
5. If the condition fails (`ConditionalCheckFailedException`), a token reuse attack is assumed: all `refresh_token` records for the user are deleted via a paginated scan, and `401 { "error": "Token reuse detected" }` is returned.
6. Issues a new RS256 JWT (`iss=petroglyph-api`, `aud=petroglyph-plugin`, `sub=<userId>`, 1-hour expiry).
7. Generates a new UUID refresh token, stores its SHA-256 hash in DynamoDB (`type=refresh_token`, 90-day TTL), and returns `200 { jwt, refreshToken }`.

### JWT Verification Middleware

All authenticated API routes are protected by `authMiddleware` (`packages/api/src/auth-middleware.ts`). For every request it:

1. Reads the `Authorization: Bearer <token>` header. Returns `401` if absent or malformed.
2. Calls `verifyJwt` (`packages/api/src/jwt.ts`), which:
   - Reads the RS256 public key from the `JWT_PUBLIC_KEY` environment variable, or falls back to the SSM parameter at `JWT_PUBLIC_KEY_SSM_PATH` (deployed as `/petroglyph/<workspace>/jwt/public-key`).
   - Caches the imported `CryptoKey` at module level so subsequent requests within the same Lambda process skip the fetch and import.
   - Verifies the token signature, algorithm (`RS256`), and required claims (`sub`, `username`).
3. On success, injects `userId` (from `sub`) and `username` into the Hono context variables, making them available to downstream route handlers as `c.var.userId` and `c.var.username`.
4. On any failure (missing token, invalid signature, expired token, missing claims), returns `401 { "error": "UNAUTHORIZED" }`.

### GET /status — Session Status Check

The plugin periodically calls `GET /status` to determine the current connection state of both GitHub (identity) and OneDrive (file source). The route is JWT-protected via the global `authMiddleware`.

**Response shape:**

```json
{
  "github": { "connected": true, "username": "<githubLogin>" },
  "oneDrive": { "connected": true },
  "oneDriveStatus": "connected_no_profile"
}
```

| Field                | Type    | Description                                                                                                                                                                     |
| -------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github.connected`   | boolean | Always `true` for an authenticated request — the JWT proves GitHub identity.                                                                                                    |
| `github.username`    | string  | The GitHub login extracted from the JWT `username` claim.                                                                                                                       |
| `oneDrive.connected` | boolean | `true` when the connection is live, whether or not a profile exists yet. `false` for a dead grant, a never-connected user, or a DynamoDB error.                                 |
| `oneDriveStatus`     | string  | `connected` (live connection with a profile), `connected_no_profile` (live connection, no profile yet), `never_connected`, or `reconnect_required` (dead grant or user record). |

The connection state comes from the `token_vaults` row's `reconnectRequired` and the `users` row's `oneDriveStatus`. Profile presence is derived from the caller's profile list, read only when the connection is live; a disconnected caller reads no profile row. No profile attribute can flip a connected user to `reconnect_required` or the reverse.

Unauthenticated requests (missing or invalid JWT) return `401 { "error": "UNAUTHORIZED" }` from the auth middleware before the handler is reached.

The plugin uses this response to decide which UI prompts to surface — for example, a **"Reconnect OneDrive"** banner when `oneDrive.connected` is `false`.

**Plugin-side polling**

The plugin polls `GET /status` on a **60-second interval** (`window.setInterval`). The call is guarded — polling only runs when a JWT is present. On a successful response the plugin reads `oneDrive.connected` and persists the value as `oneDriveConnected` via Obsidian's `saveData` API.

Polling starts:

- On `onload`, if a stored JWT is present.
- Immediately after a successful GitHub login redirect completes (`GET /auth/callback` → `obsidian://...?jwt=...`).

Polling is cancelled (interval cleared, ID set to `null`) in:

- `onunload` — plugin teardown.
- `clearCredentials` — explicit disconnect from the settings UI.

### GitHub OAuth App Registration

| Field        | Value                                    |
| ------------ | ---------------------------------------- |
| Type         | GitHub OAuth App (not a GitHub App)      |
| Callback URL | `https://<petroglyph-api>/auth/callback` |
| Scopes       | `read:user`                              |

> The `read:user` scope is used only to retrieve the user's GitHub ID and public profile. No repository access is requested.

The OAuth client secret is stored in **SSM Parameter Store (SecureString)** and accessed by the API Handler Lambda at runtime.

---

## 2. OneDrive Connection — Microsoft OAuth 2.0

Connecting OneDrive is a separate, explicit step after logging in. It uses Microsoft's OAuth 2.0 authorisation code flow with PKCE, targeting delegated permissions.

### Entra ID App Registration

| Field                   | Value                                                |
| ----------------------- | ---------------------------------------------------- |
| Type                    | Multi-tenant, public client                          |
| Supported account types | Personal Microsoft accounts AND work/school accounts |
| Redirect URI            | `obsidian://petroglyph/oauth/callback`               |
| Scopes                  | `Files.ReadWrite offline_access`                     |

> Supports both personal accounts (outlook.com, hotmail.com, live.com) and work/school accounts (Microsoft 365 / Entra ID). Multi-tenant registration is required for personal account support.

The Entra ID **client ID** and **client secret** are stored in **SSM Parameter Store (SecureString)**. Both are required for the token exchange in step 9.

### Flow

```mermaid
sequenceDiagram
    participant Plugin
    participant Browser
    participant CloudAPI as Cloud API (callback bridge)
    participant Microsoft

    Plugin->>CloudAPI: "Connect OneDrive" clicked
    CloudAPI-->>Plugin: auth URL + state (with PKCE challenge)
    Plugin->>Browser: open browser (Microsoft login URL)
    Browser->>Microsoft: user login + consent
    Microsoft-->>Browser: redirect to GET /onedrive/connect?code=...&state=...
    Browser->>CloudAPI: GET /onedrive/connect?code=...&state=...
    Note over CloudAPI: callback bridge endpoint (auth-exempt)
    CloudAPI-->>Browser: 302 redirect to obsidian://petroglyph/oauth/callback?code=...&state=...
    Browser->>Plugin: obsidian:// URI handler receives callback
    Plugin->>CloudAPI: POST /onedrive/connect {code, state} (JWT-protected)
    Note over CloudAPI: validate & delete state token<br/>(retrieve PKCE verifier from DynamoDB)
    CloudAPI->>Microsoft: token exchange (code + verifier)
    Microsoft-->>CloudAPI: access token + refresh token
    Note over CloudAPI: store OneDrive tokens in DynamoDB<br/>mark the connection connected
    CloudAPI-->>Plugin: { status: 'connected' }
```

1. User clicks **"Connect OneDrive"** in plugin settings.
2. Plugin requests an auth URL from the cloud API. The API generates a PKCE `code_verifier` and `code_challenge`, stores the verifier in DynamoDB temporarily (state token), and returns the Microsoft authorisation URL with state.
3. Plugin opens the browser to the Microsoft login URL.
4. User logs in and grants consent to Microsoft. Microsoft redirects the browser to the API's **callback bridge endpoint** (`GET /onedrive/connect`) — this is the registered OAuth redirect URI. The endpoint is **auth-exempt** because the browser has no JWT (it's an unauthenticated OAuth response).
5. The callback bridge endpoint receives `code` and `state` as query parameters, validates them, and redirects the browser to `obsidian://petroglyph/oauth/callback?code=...&state=...` (a 302 redirect). This bridges the browser (which cannot directly receive obsidian:// URIs in the OAuth response) to the Obsidian URI handler.
6. The Obsidian plugin's URI handler receives the obsidian:// redirect and extracts `code` and `state`.
7. Plugin sends `{ code, state }` to `POST /onedrive/connect` on the cloud API (JWT-protected, so the user must be authenticated).
8. Cloud API validates the state token against DynamoDB (`type='onedrive_state'`, TTL check) → 401 if invalid or expired. The state record is deleted immediately after lookup (one-time-use), and the PKCE `verifier` is read from it.
9. Cloud API completes the PKCE token exchange with Microsoft using the code, retrieved verifier, and client secret (loaded from SSM), receiving an **access token** (TTL ~1 hour) and a **refresh token** (TTL up to 90 days with `offline_access`). Returns 502 if the exchange fails.
10. `access_token`, `refresh_token`, and `expirySeconds` are written to **one** store: the connection-keyed `token_vaults` record (`userId` + `provider=onedrive`). Every reader resolves the grant from that record — the adapter, the sync-worker, the processor and the API's lifecycle path — so a rotation is visible to all of them. No OneDrive token is written to the legacy `refresh_tokens` table, which survives only for the GitHub credential and the one-time OAuth state records; `/onedrive/connect` deletes any legacy OneDrive row left there by an earlier release.
11. Connect registers **no** Microsoft Graph change notification subscription. A subscription belongs to one profile root and is created and deleted with that profile; registration is owned by `petroglyph-y5bm.3` (webhook receiver) and `petroglyph-n20i.3` (subscribe action), not the connect step. `GRAPH_NOTIFICATION_URL` and `GRAPH_LIFECYCLE_URL` stay configured for that registration.
12. Cloud API marks the connection **connected** on the user record, and connect writes **no sync profile row at all** — not even a flag on an existing one. Choosing which OneDrive folder maps to which vault path is the user's own profile action, so a fresh connect leaves the profile list empty and `/status` reports `connected_no_profile`. Connection state lives on the connection (the `token_vaults` row and the `users` row); a profile never carries it.
13. Returns `{ status: 'connected' }` to the plugin.

### Token Lifecycle

Access tokens expire approximately every hour. Readers refresh **lazily** through the shared resolver in `@petroglyph/core` (`token-resolver`) over the connection vault: the adapter, the sync-worker, the processor and the API's lifecycle path each resolve the grant for `(userId, provider=onedrive)` when they need it. A token that has reached its expiry (`now >= expirySeconds`) is exchanged with Microsoft and the rotated pair is written back to the vault row before the caller uses it; there is no early-refresh threshold. A `/onedrive/*` request itself no longer reads or refreshes a token.

```mermaid
flowchart TD
    A[Reader needs a OneDrive grant] --> B[Read the token_vaults row for userId + provider=onedrive]
    B -- no row --> Z[Reconnect required\nfast-fail]
    B --> C{Expired, or forced?}
    C -- No --> G[Return the stored access token]
    C -- Yes / already expired --> D[POST to Microsoft token endpoint]
    D --> E{Refresh succeeded?}
    E -- Yes --> F[Compare-and-set the rotated tokens\ninto the vault row, then return]
    E -- No: invalid_grant --> W[Persist reconnectRequired: true if the\nrow still holds the presented grant\nfast-fail later resolves]
```

### Token Vault (connection-keyed)

The **connection-keyed vault** is the only store any reader or writer uses for a OneDrive grant from this release: the credentialed unit is the user×provider grant, shared by every sync profile on a connection, so records are keyed `(userId, provider)` in the `token_vaults` table (schema in §4). Legacy OneDrive rows in `refresh_tokens` written before this release may still exist until cleanup (`petroglyph-l1fq`), but no code reads or writes them. `DynamoDBTokenStore` in `@petroglyph/core` is the only class that writes the vault row, and the adapter, the sync-worker, the processor and the API's lifecycle path all resolve through it. `POST /onedrive/connect` is the single blind writer, because it bootstraps the row after consent; every later write is a compare-and-set rotation.

A single writer is a correctness constraint: Microsoft invalidates a refresh token whenever it rotates the pair, so a second copy of the grant is dead as soon as the other copy rotates. Its next use returns `invalid_grant`, which the resolver persists as a sticky `reconnectRequired` and forces a manual reconnect. Key lifecycle rules (see `@petroglyph/core` `token-resolver`):

- Within one process, concurrent resolves on one connection coalesce into **one in-flight MS refresh**; across processes there is no lock, so a loser that gets `invalid_grant` re-reads the row and adopts the winner's access token when the row has rotated. Writes use **compare-and-set** on `updatedAt` + `expirySeconds` + `refreshToken`, so a rotated-in copy never overwrites the winner while Microsoft rotates refresh tokens.
- A dead grant (`invalid_grant`) persists `reconnectRequired: true` only when the row still holds the presented refresh token and the conditional write applied — subsequent resolves fast-fail until `POST /onedrive/connect` rewrites the record.
- **No record for the connection ⇒ reconnect required** (treated the same as a dead grant).

The legacy `refresh_tokens` table is no longer a copy of the OneDrive grant. It survives for the GitHub credential (`tokenHash=sha256(refreshToken)`) and for the one-time OAuth state records, and a OneDrive rotation never writes to it. The legacy components' `refresh_tokens` storage is **DEPRECATED** (kept for rollback, not deleted) and dies with the api at 6.6.5. The adapter's Graph delta link is not connection-keyed: a cursor is the read position of the walk that advanced it, so it is one row per `profileId` in `delta_tokens` (schema in §4). One `(userId, provider)` row cannot hold a read position per profile, because every profile on a connection walks the same drive and one shared cursor would move past another profile's changes.

### Reconnection

If the refresh token expires or is revoked (e.g. user hasn't synced in 90 days, or revokes access in their Microsoft account settings):

- The cloud service marks the OneDrive connection as `reconnect_required` in the user's DynamoDB record.
- On the plugin's next status check, it detects the `reconnect_required` state and presents a **"Reconnect OneDrive"** prompt, explaining the reason (expired, revoked, etc.) and offering a button to re-initiate the consent flow.

### Subscription Lifecycle Notifications

Microsoft Graph change notification subscriptions expire every 3 days (maximum). Rather than a standing scheduled renewer, Petroglyph relies on Microsoft's **lifecycle notifications** to handle subscription state reactively.

Microsoft sends lifecycle events to a dedicated `lifecycleNotificationUrl`, handled by the `POST /onedrive/lifecycle` endpoint of the API Handler Lambda (separate from the webhook receiver):

| Lifecycle event           | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reauthorizationRequired` | The handler resolves the grant through the same vault resolver the adapter uses, forced because Graph has asked for reauthorization even if the access token has not expired. The rotation writes back with compare-and-set, so the adapter reads the new pair. A dead grant persists `reconnectRequired: true` and fails the notification instead of writing a stale copy. The handler then calls `POST /subscriptions/{id}/reauthorize`. If reauthorization fails — e.g. 308 Permanent Redirect, a known Microsoft EU-datacenter issue for personal OneDrive — it falls back to deleting the subscription (`DELETE /subscriptions/{id}`, ignoring 404) and re-registering a fresh one, then marks the user connected. Only if the recreate also fails does it mark OneDrive as `reconnect_required` in DynamoDB. |
| `subscriptionRemoved`     | Marks OneDrive as `reconnect_required` in DynamoDB immediately.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `missed`                  | Logs to CloudWatch; Processor Lambda will catch up on next manual sync.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

#### Microsoft Graph source of truth (verify before changing behavior)

Lifecycle handling in this integration must be updated only against verified Microsoft Graph documentation, not assumptions.

- Lifecycle notifications and required app actions: https://learn.microsoft.com/en-us/graph/change-notifications-lifecycle-events
- `POST /subscriptions/{id}/reauthorize` reference: https://learn.microsoft.com/en-us/graph/api/subscription-reauthorize?view=graph-rest-1.0
- Subscription update (`PATCH /subscriptions/{id}`) reference: https://learn.microsoft.com/en-us/graph/api/subscription-update?view=graph-rest-1.0

### Local OneDrive flow harness

For debugging the end-to-end auth sequence without the Obsidian plugin UI, Petroglyph includes a local harness:

```sh
pnpm --filter @petroglyph/api local-onedrive-flow
```

The harness follows the same request flow as the app:

1. `GET /auth/url` and `GET /auth/callback` to mint local GitHub credentials.
2. `GET /onedrive/auth-url` to start OneDrive auth.
3. `GET /onedrive/connect?code=...&state=...` to inspect the callback bridge response.
4. `POST /onedrive/connect` to complete the OneDrive connection.
5. `POST /auth/refresh` to mint a fresh JWT and confirm the refresh path still works.

It stores its local state in `.working-docs/local-onedrive-flow.json` by default. The API must be started with `MICROSOFT_REDIRECT_URI` pointing at the harness callback server (default port `8787`), so Microsoft can return the OneDrive auth code locally.

In every `reconnect_required` case the plugin surfaces a **"Reconnect OneDrive"** prompt on its next `/status` poll, explaining the reason. There is no SNS email alert — the plugin is the primary UI for error surfacing.

---

## 3. Sync Profiles

A **Sync Profile** binds a source (an OneDrive folder) to a destination (an Obsidian vault path) with associated settings. The server stores the profile in DynamoDB so its definition reaches every plugin instance (e.g. home laptop and work laptop). The destination is not part of that definition — see [Destination](#destination).

### Profile Shape

```typescript
interface SyncProfile {
  profileId: string; // UUID from POST /profiles
  userId: string; // GitHub user ID
  name: string; // e.g. "Work Notes"
  sourceFolderPath: string; // e.g. "OnyxBoox/Work", canonical form
  pollingIntervalMinutes: number; // default 5
  enabled: boolean; // participates in the delivery feed
  active: boolean; // walked by the legacy catch-up sweep
  initialSyncEnabled: boolean;
  createdAt: string; // ISO 8601
  updatedAt: string;
  deletedAt?: string; // ISO 8601; set by DELETE, read only
  purgedAt?: string; // ISO 8601; set when the purge completes
}
```

There is no destination field: the server neither accepts nor returns one.

### Destination

The vault folder a profile syncs into is plugin state, held in the plugin's data file as `profileDestinations`, keyed by `profileId`. `createProfile` and `editProfile` write an entry once the server confirms the profile, and `deleteProfile` removes one once the server confirms the delete.

No profile list read writes the map. A `GET /profiles` answer that omits a row — an eventually consistent read, or a failed request — used to erase the destination, so the map is written only by the three profile mutations. A list that omits a profile leaves its destination in place, and the profile gets it back when a list returns it again.

Only a delete this device confirms removes an entry. A profile deleted on another device therefore leaves one string behind, and the cost is only that string: the plugin reads the map for a profile a list returned, so nothing can reach the entry.

### Plugin UI

Profiles can be created, edited, and deleted from the plugin's Obsidian settings panel. Each operation calls the corresponding API endpoint (`POST /profiles`, `PUT /profiles/:id`, `DELETE /profiles/:id`) and then refreshes the local state via `loadProfiles()`.

A connected user with no profile is a normal state, because connect establishes the connection only. The settings panel and a manual sync both show `No profiles yet - create one to start syncing`, and the plugin syncs nothing until the user creates a profile.

On deletion, `activeProfileId` is cleared locally _before_ `loadProfiles()` is called. This ordering is deliberate: `loadProfiles()` uses the locally-stored ID as a fallback when the API returns no `active: true` profile, so clearing it first ensures the deleted profile is not silently re-applied by the fallback path.

### Device Behaviour

- Each plugin instance selects **one active profile** from the user's profile list (Phase 1).
- The active profile ID is persisted in plugin-local settings but the API is the authoritative source. On every `loadProfiles()` call, if any profile carries `active: true` from the server, that value overwrites the locally-stored ID. The local value is used only as a fallback when the API returns no active profile.
- Profile _definitions_ (source and settings) are always read from the cloud API, ensuring changes propagate across devices without manual reconfiguration. The destination is the exception: it stays on the device that set it, so two devices can write into different vault folders.
- `loadProfiles()` also cleans up any locally-stored `feedCursors` and `feedEtags` whose profile IDs no longer appear in the API response — a profile that has been deleted server-side will have its feed cursor and recorded file versions removed locally on the next load. Destinations do not take part in this cleanup; see [Destination](#destination).
- Future phases may allow multiple active profiles per vault.

---

## 4. DynamoDB Schema (Auth-Related Tables)

### `users`

| Attribute                  | Type        | Description                                                                                                                                                                                                                        |
| -------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `userId`                   | String (PK) | GitHub user ID                                                                                                                                                                                                                     |
| `githubUsername`           | String      | GitHub login name                                                                                                                                                                                                                  |
| `oneDriveStatus`           | String      | Stored values are `connected` and `reconnect_required`. `GET /status` derives `never_connected` from an absent connection and `connected_no_profile` when the connection is live and the profile list is empty; it stores neither. |
| `oneDriveDisconnectReason` | String?     | `expired` \| `revoked` \| `error`                                                                                                                                                                                                  |
| `createdAt`                | String      | ISO 8601                                                                                                                                                                                                                           |

### `refresh_tokens`

This table holds the GitHub credential (issued after login) and short-lived OAuth state tokens (issued by `GET /onedrive/auth-url`). From this release no code reads or writes a OneDrive grant here — those live in `token_vaults` — and `/onedrive/connect` deletes any legacy OneDrive row (no `type` attribute, keyed `tokenHash=userId`) left by an earlier release. The `type` attribute discriminates between the record kinds.

| Attribute    | Type        | Description                                                                                    |
| ------------ | ----------- | ---------------------------------------------------------------------------------------------- |
| `token`      | String (PK) | Raw UUID for `onedrive_state`; SHA-256 hash for `refresh_token`                                |
| `type`       | String      | `onedrive_state` \| `refresh_token`                                                            |
| `verifier`   | String?     | PKCE code verifier — present on `onedrive_state` records; absent on `refresh_token`            |
| `userId`     | String?     | FK to `users` (present on `refresh_token` records; absent on `onedrive_state`)                 |
| `ttl`        | Number      | Unix timestamp used as DynamoDB TTL (10 minutes for state tokens, ~90 days for sessions)       |
| `superseded` | Boolean?    | `true` once the token has been rotated; used for atomic reuse detection — `refresh_token` only |
| `replacedBy` | String?     | Hash of the token that replaced this one — `refresh_token` only (rotation audit)               |

### `token_vaults`

The connection-keyed token vault, and the only store any reader or writer uses for a OneDrive grant from this release. One record per (user, provider); `DynamoDBTokenStore` is the only writer, and every rotation writes with compare-and-set so concurrent refreshes never lose the winner.

| Attribute           | Type        | Description                                                         |
| ------------------- | ----------- | ------------------------------------------------------------------- |
| `userId`            | String (PK) | Owner of the grant                                                  |
| `provider`          | String (SK) | `onedrive`                                                          |
| `accessToken`       | String      | Current access token                                                |
| `refreshToken`      | String      | Current refresh token (rotated on every refresh)                    |
| `expirySeconds`     | Number      | Epoch seconds when the access token expires                         |
| `updatedAt`         | String      | ISO 8601; part of the CAS write condition                           |
| `reconnectRequired` | Boolean     | `true` once the grant is invalid, until `/connect` rewrites the row |

### `delta_tokens`

The adapter's per-profile Graph delta cursor: one row per profile, holding the terminal delta link of that profile's last finished walk. The connection-keyed `delta_states` table is retired — its `(userId, provider)` key could not keep two profiles on one connection apart.

| Attribute    | Type        | Description                                                                                       |
| ------------ | ----------- | ------------------------------------------------------------------------------------------------- |
| `profileId`  | String (PK) | The profile the walk reads for                                                                    |
| `deltaLink`  | String?     | The terminal `@odata.deltaLink` the profile's last finished walk ended on; absent on a legacy row |
| `deltaToken` | String?     | The legacy sync worker's token; not a cursor                                                      |
| `updatedAt`  | String      | ISO 8601                                                                                          |

**Two writers share this row, and neither may replace it.** The adapter writes `deltaLink` and `updatedAt`; the legacy sync worker writes `deltaToken` and `updatedAt`, until it retires. The write domains are disjoint: the adapter owns `deltaLink` and the legacy worker owns `deltaToken`; `updatedAt` is shared and moved by either writer. Each write sets only its own cursor attribute, because a whole-item put from either side replaces the row and drops the other's cursor — a `/sync/run` that put the item would erase the adapter's `deltaLink`, and the next walk would re-enumerate the whole drive. That constraint is not cosmetic: it is what lets the two sync paths share one row while the legacy worker is still live. A conditional commit on this row must compare the exact `deltaLink` it read, never `updatedAt`, because a legacy `/sync/run` write moves `updatedAt` without touching the cursor (`petroglyph-n20i.10` owns the conditional commit).

The store reads a row with no `deltaLink` as no cursor: a legacy row holds a token the adapter cannot resume from, so the walk re-enumerates and overwrites that row with a real `deltaLink`. A `deltaLink` that is present but malformed fails validation instead, because that is a corrupted cursor rather than a legacy one. A `410` reset clears only the adapter's `deltaLink`, leaving the legacy `deltaToken` in place. A stored cursor always names a finished walk: the adapter writes only the terminal `@odata.deltaLink`, after every page has been handed to the event log, and a deferred walk leaves the cursor row untouched. The continuation bell carries the walk's resume `@odata.nextLink` for the one profile it names, so the row never holds a transient pagination position. If a continuation message is lost, the next nudge restarts from the last terminal cursor and re-walks pages already landed; the event log dedupes the repeats, so nothing is lost.

### `sync_profiles`

| Attribute                | Type        | Description                                                                                       |
| ------------------------ | ----------- | ------------------------------------------------------------------------------------------------- |
| `userId`                 | String (PK) | FK to `users`                                                                                     |
| `profileId`              | String (SK) | Profile identifier. Always a `randomUUID` from `POST /profiles`; no other path creates a profile. |
| `name`                   | String      | Human-readable profile name                                                                       |
| `sourceFolderPath`       | String      | OneDrive folder path to watch, in canonical form — see [glossary](glossary.md#terms)              |
| `pollingIntervalMinutes` | Number      | How often to poll for changes (default: `5`)                                                      |
| `enabled`                | Boolean     | Whether the profile participates in sync runs (default: `true`)                                   |
| `active`                 | Boolean     | Legacy server-side selection flag — see [Profile selection](glossary.md#profile-selection)        |
| `createdAt`              | String      | ISO 8601                                                                                          |
| `updatedAt`              | String      | ISO 8601                                                                                          |
| `deletedAt`              | String?     | ISO 8601; set by soft delete, never cleared                                                       |
| `purgedAt`               | String?     | ISO 8601; set by the purge lambda after the profile's stored content is removed                   |

`userId` as partition key means all profiles for a user are co-located, making list-by-user the primary key query rather than a GSI scan. Source is stored as a flat string field rather than a nested map — the current single-provider design doesn't require the extra indirection. The destination is not stored here at all; it is plugin state, see [Destination](#destination).

---

## 5. SSM Parameter Store Layout

Parameters are namespaced by Terraform workspace under `/petroglyph/<workspace>/`, so the `production` and `qa` tiers cannot collide. Sweep one tier with `aws ssm get-parameters-by-path --path /petroglyph/<workspace>/ --recursive`.

| Parameter                                        | Type         | Description                                |
| ------------------------------------------------ | ------------ | ------------------------------------------ |
| `/petroglyph/<workspace>/github/client-id`       | SecureString | GitHub OAuth App client ID                 |
| `/petroglyph/<workspace>/github/client-secret`   | SecureString | GitHub OAuth App client secret             |
| `/petroglyph/<workspace>/jwt/private-key`        | SecureString | RS256 private key (PEM) used to issue JWTs |
| `/petroglyph/<workspace>/jwt/public-key`         | SecureString | RS256 public key (PEM) for verifying JWTs  |
| `/petroglyph/<workspace>/onedrive/client-id`     | SecureString | Entra ID app client ID                     |
| `/petroglyph/<workspace>/onedrive/client-secret` | SecureString | Entra ID app client secret                 |

Every row is read by deployed code — [ops.md](ops.md#secrets) maps each live parameter to the service that reads it, and covers regeneration after a loss.

> **Note:** Per-user OneDrive token state is stored in DynamoDB (`token_vaults` table). SSM stores only system-level configuration/secrets.

---

## 6. Security Considerations

- **Client secrets** never leave the cloud service. The Entra ID client secret and GitHub OAuth client secret are stored in SSM and only accessed by Lambda functions. The plugin never sees them.
- **PKCE** is used for the OneDrive OAuth flow, preventing authorisation code interception attacks even though the app is a public client.
- **Refresh token rotation** detects replay attacks: using a superseded refresh token immediately purges all active tokens for the user. The superseded flag is set via an atomic DynamoDB `UpdateItem` with a `ConditionExpression`, preventing a TOCTOU race where two concurrent requests with the same token could each pass a read-then-check validation.
- **JWT key pair** uses RS256 (asymmetric). The public key is stored in SSM at `/petroglyph/<workspace>/jwt/public-key` (or overridden via `JWT_PUBLIC_KEY` env var) and is imported once at module level (cached for the lifetime of the Lambda process). Rotation of the key pair invalidates all active JWTs; users re-authenticate on the next API call via the refresh token.
- **SSM SecureString** parameters are encrypted at rest using AWS KMS. Access is restricted to the Lambda execution roles via IAM.
- **CSRF protection via server-side state tokens**: `GET /auth/url` requires a non-empty `returnUri`, generates a UUID state token, stores both in DynamoDB (`refresh_tokens` table, `type=oauth_state`, TTL 10 minutes), and includes the state in the GitHub OAuth URL. The callback handler validates the state against DynamoDB and **deletes it before exchanging the code** (one-time-use), so the token cannot be replayed even if intercepted after the redirect. Keeping `returnUri` on the same short-lived state record means the server can trust the caller's intended return target without accepting it later as a separate callback input. Validation survives any plugin restart or context loss during the OAuth redirect.
