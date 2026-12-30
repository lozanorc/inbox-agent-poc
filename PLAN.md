# Gmail inbox POC: implementation plan

Written 2026-12-30 for an implementing agent with no earlier context. Read `AGENTS.md` first.

## 1. Purpose

Clara wants to find invoices in a cardholder's Gmail and attach them to card transactions. This POC covers the first two parts:

| Part | Ticket | Question to answer |
|---|---|---|
| A. Connect | [TRA-5280](https://linear.app/claratech/issue/TRA-5280) | Can our own code connect a Gmail mailbox read-only, and get Google access tokens later without the user present? |
| B. Scan | [TRA-5281](https://linear.app/claratech/issue/TRA-5281) | Can we find new mail with attachments incrementally, without missing or duplicating messages? |

An earlier POC proved the Auth0 and Gmail calls by hand with curl. No application code exists yet.

The result is a small local service plus `FINDINGS.md`. It is not production code. Clara's transactions services use Java and Spring Boot, so expect to carry over the findings, SQL and logic rather than the code itself.

### Out of scope

- Reading headers or bodies, downloading attachments, invoice detection (TRA-5282)
- Extraction, matching, attaching documents
- Production deployment, real users, production Auth0 clients or tenants
- KMS or MSK integration, multi-country tenants, Google verification and CASA
- Gmail hook (`users.watch` and Pub/Sub)
- A formal live test round: failure paths, long-running tokens, several mailboxes
- HTML receipts without attachments (needs a separate query and ticket)
- Any AI or LLM processing of mailbox data

## 2. Decisions

Do not change these without asking the user.

| Topic | Decision |
|---|---|
| Stack | Node.js 24 (`.nvmrc`), TypeScript in strict mode, ES modules, npm, Postgres |
| Libraries | Fastify with `@fastify/cookie` and `@fastify/session`, `pg`, `zod`, `jose`. Tests: Vitest and `@testcontainers/postgresql` |
| HTTP and DB access | Built-in `fetch` and plain SQL through `pg`. No Google or Auth0 SDK, no ORM |
| Shape | One process, one package, bound to `127.0.0.1:8080` |
| Trigger | Polling every 5 minutes |
| Gmail scope | `gmail.readonly` only |
| Auth0 connection | `google-inbox-readonly`. Never the production Google login connection |
| Google refresh token | Never received or stored by us. Auth0 Token Vault holds it |
| Google access token | Memory only |
| Stored mail data | Gmail message ID and thread ID only |
| Watermark | Scan start time, not `internalDate`, because `messages.list` does not return `internalDate` |
| Mail scope | Inbox only by default, as the ticket says. Keep the query in one place so this is easy to change |

Node 24 runs TypeScript directly, so there is no build step or `tsx`. Set `noEmit`, `erasableSyntaxOnly`, `verbatimModuleSyntax` and `allowImportingTsExtensions` in `tsconfig.json`, and use `.ts` in relative imports. Node does not check types, so `npm run typecheck` must run separately.

## 3. Human setup

An agent must not do these steps. Ask the user to complete them, and never ask for secrets in chat; the user puts them in `.env`.

1. Start Docker.
2. Confirm which **non-production** Auth0 tenant to use and that these exist there:
   - Connection `google-inbox-readonly`, Purpose set to **Connected Accounts for Token Vault**, offline access enabled
   - Client `gmail-readonly-backend`: Regular Web Application, Token Vault grant on, refresh token rotation **off**
   - The connection toggled **on** for that client (connection > Applications tab)
3. On that client, allow these callback URLs:
   - `http://localhost:8080/auth/callback`
   - `http://localhost:8080/connect/callback`
4. In Auth0 > APIs > My Account API, authorize the client for user access to the connected accounts scopes: `create`, `read` and `delete:me:connected_accounts`.
5. Add the test Gmail account as a test user on the Google consent screen (GCP project `clara-inbox-agent-poc`).
6. For Phase 3 only: enable Privileged Worker on a client (see Phase 3).

### Configuration

Create `.env.example` with these names, keeping only the non-secret defaults shown. `.env` must be git-ignored.

```
AUTH0_DOMAIN=
AUTH0_CLIENT_ID=
AUTH0_CLIENT_SECRET=
AUTH0_CONNECTION=google-inbox-readonly
TOKEN_ENCRYPTION_KEY=          # base64, 32 random bytes
DATABASE_URL=postgres://gmail_poc:gmail_poc@localhost:5432/gmail_poc   # local only, matches compose.yaml
TOKEN_MODE=refresh-token       # or privileged-worker
SCAN_ENABLED=false
SCAN_INTERVAL_MINUTES=5
```

Load it with Node's `--env-file-if-exists=.env`, and use the defaults above when a variable is unset. Validate with `zod` at startup and fail with a message naming any invalid variable. Never print its value.

The Auth0 variables and `TOKEN_ENCRYPTION_KEY` have no defaults. If they are all missing, the app still starts, but with connecting and scanning disabled and a clear message on `/`. If only some are set, fail at startup. This lets Phases 0 and 1 run without credentials.

## 4. Architecture

```
Browser -> connect routes -> Auth0 client -> Auth0 -> Google consent
                 |
                 v
          mailbox_connection
                 ^
Timer ---------> |
Manual API ----> MailboxScanner -> GoogleTokenProvider -> Auth0 Token Vault
                 |             \-> GmailClient ---------> Gmail API
                 v
          mailbox_message, scan_run
```

Suggested layout:

```
src/
  main.ts          # wiring, startup, shutdown
  config.ts
  connect/         # routes, Auth0 client, session state
  token/           # token providers, cipher
  gmail/           # Gmail client, retry
  scan/            # scanner, scheduler
  db/              # pool, queries, migration runner
migrations/001_init.sql
test/
```

Keep these three as interfaces, because each has a real second implementation:

```ts
interface GoogleTokenProvider {
  tokenFor(connection: MailboxConnection): Promise<GoogleAccessToken> // value, expiresAt, scopes
  invalidate(connectionId: string): void
}

interface TokenCipher { // local AES key now, KMS later
  encrypt(plaintext: string, connectionId: string): Buffer
  decrypt(ciphertext: Buffer, connectionId: string): string
}

interface GmailClient { // real client, and a fake for scanner tests
  listMessages(accessToken: string, query: MessageQuery, pageToken?: string): Promise<MessagePage>
  getProfile(accessToken: string): Promise<MailboxProfile>
}
```

Pass dependencies in through function or constructor parameters; no dependency injection framework. HTTP clients take their base URL as a parameter so tests can point them at a local server. Validate external responses with `zod`.

### Logging

- Set Fastify's `disableRequestLogging: true`. Its default logs include the full URL, and callback URLs contain authorization codes.
- Log only chosen fields. Never log request, response, config, token or raw error objects.
- Use one error handler that returns a safe code and message, never a stack trace or upstream body.

### Database (`migrations/001_init.sql`)

`npm run db:migrate` applies the SQL files in order, each in a transaction, and records them in a `schema_migrations` table. A small script is enough.

```sql
CREATE TABLE mailbox_connection (
    id                    UUID PRIMARY KEY,
    auth0_user_id         TEXT NOT NULL,
    email                 TEXT NOT NULL,
    connected_account_id  TEXT,
    status                TEXT NOT NULL
        CHECK (status IN ('active', 'needs_reconnect', 'disconnected')),
    refresh_token_cipher  BYTEA,          -- Auth0 refresh token; null in privileged-worker mode
    watermark             TIMESTAMPTZ,    -- null until the first scan succeeds
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (auth0_user_id, email)
);

CREATE TABLE mailbox_message (
    connection_id     UUID NOT NULL REFERENCES mailbox_connection(id) ON DELETE CASCADE,
    gmail_message_id  TEXT NOT NULL,
    gmail_thread_id   TEXT NOT NULL,
    discovered_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (connection_id, gmail_message_id)
);

CREATE TABLE scan_run (
    id              UUID PRIMARY KEY,
    connection_id   UUID NOT NULL REFERENCES mailbox_connection(id) ON DELETE CASCADE,
    trigger         TEXT NOT NULL
        CHECK (trigger IN ('backfill', 'poll', 'sweep', 'manual')),
    status          TEXT NOT NULL
        CHECK (status IN ('running', 'succeeded', 'failed')),
    window_start    TIMESTAMPTZ NOT NULL,
    started_at      TIMESTAMPTZ NOT NULL,
    finished_at     TIMESTAMPTZ,
    pages           INT NOT NULL DEFAULT 0,
    listed          INT NOT NULL DEFAULT 0,
    inserted        INT NOT NULL DEFAULT 0,
    error_code      TEXT                  -- safe code only, never a response body
);
```

### Local endpoints

| Endpoint | Purpose |
|---|---|
| `GET /` | Minimal page: connect button, connections, statuses, last scan |
| `GET /auth/login` | Start Auth0 login |
| `GET /auth/callback` | Finish login, start the connect request |
| `GET /connect/callback` | Finish the connection |
| `GET /api/connections` | List connections, without tokens |
| `POST /api/connections/{id}/scan` | Run a manual scan |
| `POST /api/connections/{id}/disconnect` | Revoke and disconnect |

## 5. Part A: connect flow

`<tenant>` is `AUTH0_DOMAIN`. All steps use the same client, because Auth0 refresh tokens only work with the client that issued them.

1. **Login.** Redirect to:
   ```
   GET https://<tenant>/authorize
     ?response_type=code
     &client_id=...
     &redirect_uri=http://localhost:8080/auth/callback
     &audience=https://<tenant>/me/
     &scope=openid profile offline_access create:me:connected_accounts read:me:connected_accounts delete:me:connected_accounts
     &state=<random>&nonce=<random>
   ```
2. **Exchange the code.** Verify `state` first, then `POST https://<tenant>/oauth/token` with `grant_type=authorization_code`. Expect an access token for the My Account API, an ID token and an Auth0 refresh token. Validate the ID token's issuer, audience, expiry and nonce. Its `sub` is `auth0_user_id`.
3. **Request the connection.**
   ```
   POST https://<tenant>/me/v1/connected-accounts/connect
   Authorization: Bearer <my_account_token>
   { "connection": "google-inbox-readonly",
     "redirect_uri": "http://localhost:8080/connect/callback",
     "state": "<new random>" }
   ```
   Returns `auth_session`, `connect_uri` and `connect_params.ticket`. Keep `auth_session` and the token in the server session only.
4. **Redirect immediately** to `<connect_uri>?ticket=<ticket>`. Tickets are short-lived.
5. **Complete.** The browser returns with `connect_code`. Verify `state`, then:
   ```
   POST https://<tenant>/me/v1/connected-accounts/complete
   Authorization: Bearer <my_account_token>
   { "connect_code": "...", "auth_session": "...", "redirect_uri": "http://localhost:8080/connect/callback" }
   ```
   Without this call the grant looks successful but is not saved.
6. **Check and save.** Confirm the granted scopes include `gmail.readonly`; the user can untick it. Get a Google access token (below), call Gmail `users.getProfile` for the mailbox address, then upsert the connection as `active` with the encrypted refresh token. Clear the session values. Reconnecting must update the existing row and keep its watermark.
7. **Backfill.** Start the first scan.

Session cookie: `HttpOnly`, `SameSite=Lax`, and `secure: false` because this is local HTTP. `Strict` would drop the session on the return redirect. Use the in-memory session store with a random secret generated at startup. Open the app at `http://localhost:8080`, not `127.0.0.1`, or the cookie will not match the callback URL.

Use `jose` to verify the ID token against `https://<tenant>/.well-known/jwks.json`.

**Verify, do not assume:**
- The earlier POC used one client to connect and another to mint the refresh token. Doing both with one client in one login is expected to work but is unproven. If no refresh token comes back, check Auth0's Multi-Resource Refresh Token setup, then stop and report.
- Auth0's docs mention `connect_code` in the URL fragment, but the earlier POC saw it as a query parameter. If it arrives as a fragment the server cannot read it. Report this before adding browser code.

### Getting a Google access token (`refresh-token` mode)

```
POST https://<tenant>/oauth/token
{ "grant_type": "urn:auth0:params:oauth:grant-type:token-exchange:federated-connection-access-token",
  "subject_token": "<auth0_refresh_token>",
  "subject_token_type": "urn:ietf:params:oauth:token-type:refresh_token",
  "requested_token_type": "http://auth0.com/oauth/token-type/federated-connection-access-token",
  "connection": "google-inbox-readonly",
  "client_id": "...", "client_secret": "..." }
```

- Cache in memory per connection until 60 seconds before `expires_in`. The lifetime can be well under an hour.
- Do not send `login_hint`. In the live test on 2026-12-30, sending the mailbox address failed with `federated_connection_refresh_token_not_found`, while the same exchange without it worked. After each new exchange, call `getProfile` and fail with `mailbox_mismatch` if the address differs. Choosing between several mailboxes for one user is unsolved.

### Encryption

AES-256-GCM from `node:crypto` with a random 12-byte IV per value, stored as `version byte | IV | ciphertext and tag`. Use the connection ID as additional authenticated data. This local key replaces KMS for the POC only.

### Disconnect

1. Get a Google access token and call `POST https://oauth2.googleapis.com/revoke` with it.
2. Delete the connected account through the My Account API. Take the exact path from the [Auth0 docs](https://auth0.com/docs/secure/call-apis-on-users-behalf/token-vault/connected-accounts-for-token-vault), "Delete connected account".
3. Delete the stored refresh token, clear the cache, set `disconnected`, and delete that mailbox's `mailbox_message` rows.

If a remote step fails, still stop scanning, and report clearly which step failed. Do not claim access was revoked. If two connections share one Auth0 refresh token, disconnecting one must not break the other.

### Known errors

| Symptom | Cause |
|---|---|
| `invalid_request` on connect | Purpose is not "Connected Accounts for Token Vault", or the `ticket` is missing |
| `Rotating refresh token not supported` | Rotation is on for the client. Never turn it off on a production login client |
| `invalid_grant` | Refresh token came from another client, or was revoked |
| Token Vault grant greyed out | The client is public. It must be confidential |
| `federated_connection_refresh_token_flow_failed` | Google access was revoked or expired |
| `federated_connection_refresh_token_not_found` | Token Vault has no Google token for this user, or a `login_hint` was sent |

Google expires refresh tokens after **7 days** for External apps in Testing status when they request scopes like this one. A test mailbox that needs reconnecting after a week is expected, not a bug. Record it if seen.

## 6. Part B: scan

### Gmail request

```
GET https://gmail.googleapis.com/gmail/v1/users/me/messages
  ?q=after:<epoch_seconds> has:attachment
  &labelIds=INBOX
  &maxResults=500
  &pageToken=<token>
```

`labelIds` is a separate parameter. The ticket shows it inside `q`, which is wrong. The response has only `id` and `threadId`, newest first; `messages` is missing when there are no results. Encode the query properly.

### Algorithm

```
scan(connection, trigger):
  take a per-connection lock; if already held, skip
  startedAt = now()                       # before the first request

  windowStart =
    no watermark : startedAt - 7 days     # backfill
    sweep        : min(watermark - 10 min, startedAt - 24 h)
    otherwise    : watermark - 10 min

  record scan_run as running
  repeat:
    page = listMessages(after = floor(windowStart in seconds), pageToken)
    in one transaction:
      insert messages ON CONFLICT DO NOTHING
      update scan_run counts
  until no nextPageToken

  in one transaction:
    watermark = startedAt
    scan_run = succeeded
```

Rules:

- **Move the watermark only after every page is saved.** A crash or failure leaves it unchanged, so the next run repeats the window.
- Use `startedAt`, not finish time, or mail that arrives during a scan could be lost.
- The watermark never moves backwards.
- The unique key makes repeated windows harmless.
- After long downtime the window starts at the old watermark. Do not cap it.
- Hold the lock with a Postgres session advisory lock (`pg_try_advisory_lock`) on one client checked out of the pool for the whole scan. Unlock and release that same client in `finally`. Size the pool above the number of simultaneous scans, since each one also needs a client for its writes. Do not keep a database transaction open during HTTP calls.
- On startup, mark `running` scans left by a crash as `failed` with code `interrupted`.
- Pass in `now: () => Date` and `sleep`. Never call `Date.now()` or `new Date()` directly in scan or retry code.

### Schedule

- Poll every 5 minutes, measured from the end of the previous run, for `active` connections only.
- Sweep once per day, covering 24 hours.
- One mailbox failing must not stop the others.
- Scan at most 5 mailboxes at once.
- Schedule the next run with `setTimeout` after the current one ends, not `setInterval`, so runs cannot overlap. Catch every error in the loop so a rejected promise cannot stop the process.
- On `SIGINT` or `SIGTERM`, stop scheduling, let current scans finish for up to 10 seconds, then close the server and pool.

### Errors

| Response | Action |
|---|---|
| Gmail 401 | Invalidate the cached token, exchange again, retry **once** |
| Second 401 | Fail with `gmail_unauthorized`; do not change connection status |
| Auth0 `federated_connection_refresh_token_flow_failed` | `needs_reconnect`, stop scanning |
| Auth0 `federated_connection_refresh_token_not_found` | `needs_reconnect`, stop scanning (Phase 2.1) |
| `mailbox_mismatch` | Fail without retry; status stays `active` |
| Auth0 `invalid_grant` for the refresh token | `needs_reconnect` |
| Gmail 403 with insufficient scope | `needs_reconnect` |
| Gmail 429, or 403 with a rate-limit reason | Exponential backoff with jitter, up to 5 attempts; respect `Retry-After` |
| 5xx or timeout | Same backoff, then fail; status stays `active` |
| Other 4xx | Fail without retry |

Temporary errors must never become `needs_reconnect`. Give every `fetch` an `AbortSignal.timeout(...)`, since it has no useful default. `fetch` does not throw on 4xx or 5xx, so check the status.

Quota is not a concern at this size: `messages.list` costs 5 units, and the limits are 6,000 units per minute per user and 1,200,000 per project.

## 7. Phases

Complete and verify each phase before starting the next. Commit after each one.

### Phase 0: scaffold
- `git init`, `.gitignore` (including `.env`, `*.pem`, `node_modules/`), `.nvmrc`, `package.json` with a committed lockfile, Fastify app, `compose.yaml` with Postgres, migration, `.env.example`, `README.md` with run steps.
- Scripts: `start`, `dev`, `typecheck`, `test` (single run), `db:migrate`, and `check` (typecheck, then test).
- **Done when:** `npm run check` passes and the app starts against local Postgres.

### Phase 1: scanner with a fake Gmail
Needs no credentials, so it can proceed while the user completes section 3.
- Scanner, repositories, `GmailClient`, retry handling, scheduler.
- **Done when** automated tests prove:
  1. First scan uses a 7-day window and reads several pages
  2. Later scans use watermark minus 10 minutes
  3. Overlapping scans create no duplicates
  4. Failure on page 2 keeps page 1's messages and leaves the watermark unchanged, and the next run recovers
  5. Mail arriving during a scan is found by the next scan
  6. An empty result still advances the watermark
  7. Two simultaneous scans of one mailbox result in one run
  8. A sweep covers 24 hours, and further back if the watermark is older
  9. Every row in the error table behaves as described
  10. `labelIds` is sent as its own parameter and `q` is encoded correctly

  Use Testcontainers Postgres for database tests, a local `node:http` server for client tests, and a controllable `now` and `sleep`. Do not mock `pg`.

### Phase 2: connect flow
- Everything in section 5, including disconnect. Unit-test `state` checks, encryption, missing scope, disconnect failures and error mapping.
- **Done when:** the tests pass, the user connects a test mailbox in the browser, the connection is `active`, and the backfill succeeds. Disconnect is covered by automated tests only; say so in `FINDINGS.md`.

### Phase 2.1: token logs and missing-token handling
Phases 0 to 2 are built. The live connection worked on 2026-12-30. This phase makes token renewal visible and fixes one status gap. Do not change the connect flow, scan logic or token caching rules.

**1. Reconnect when Auth0 has no Google token**

`federated_connection_refresh_token_not_found` currently fails the scan but leaves the mailbox `active`, so every later scan fails too. Treat it like `federated_connection_refresh_token_flow_failed` in `src/scan/scanner.ts`: set `needs_reconnect` and stop scanning.

**2. Structured logs**

| Event | Level | When | Fields |
|---|---|---|---|
| `google_token_requested` | info | Just before asking Auth0 for a token | `connectionId`, `reason` |
| `google_token_received` | info | The token passed the mailbox check | `connectionId`, `expiresInSeconds` |
| `google_token_failed` | warn | The exchange or mailbox check failed | `connectionId`, `code` |
| `connection_needs_reconnect` | warn | Status changed to `needs_reconnect` | `connectionId`, `code` |
| `scan_finished` | info, or warn if failed | A scan run ended | `connectionId`, `runId`, `trigger`, `status`, `pages`, `listed`, `inserted`, `durationMs`, `code` if failed |
| `scan_skipped` | info | No scan ran | `connectionId`, `trigger`, `reason`: `locked` or `not_active` |

`reason` for `google_token_requested`:

| Value | Meaning |
|---|---|
| `not_cached` | No token in memory, for example after a restart |
| `expiring` | Less than 60 seconds left |
| `rejected_by_gmail` | Gmail returned 401 and the token was invalidated |
| `connect` | First token during the connect flow. No `connectionId` exists yet, so leave it out |

- Do not log when a cached token is reused.
- `invalidate()` deletes the cached token, so the provider must remember that Gmail rejected it, or the reason would be wrongly logged as `not_cached`. Disconnect also calls `invalidate()`; that must not leave a stale reason behind.
- Pass in a small logger interface (`info` and `warn`, each taking fields and an event name). Use Fastify's `app.log` in `main.ts` and a recording logger in tests. Do not add a logging library.
- Replace the existing `console.error` calls in the scheduler with the same logger.
- The section 4 logging rules apply. Never log tokens, email addresses, Auth0 user IDs, authorization codes, or raw errors and responses.

**Done when** `npm run check` passes with tests that prove:
1. The missing-token error sets `needs_reconnect`, and the next scan is skipped with `reason=not_active`
2. Each `reason` is logged in the right case, including `expiring` with a controlled clock and `rejected_by_gmail` after a 401
3. Reusing a cached token logs nothing
4. A successful and a failed scan each log one `scan_finished` with the right counts and code
5. No recorded log contains the test access token, refresh token, client secret, email address or Auth0 user ID

Then update the README with the log events, and give the user these steps for a live check:
- Restart the app and scan: expect `not_cached`, then `google_token_received`
- Scan again right away: expect no token logs
- Keep the app running until the logged `expiresInSeconds` has passed, then scan: expect `expiring`, then `google_token_received` and a successful scan

### Phase 3: Privileged Worker token mode
This may remove the need to store Auth0 refresh tokens, and with it the encryption work that TRA-5280 appears to be waiting on. Confirm that reading of the blocker with the user.

Docs: [Privileged Worker Token Exchange](https://auth0.com/docs/secure/call-apis-on-users-behalf/token-vault/privileged-worker-token-exchange-with-token-vault)

- The user configures a client with Private Key JWT authentication, the Privileged Worker public key, an IP allowlist containing the machine's current egress IP, and a permission for only `google-inbox-readonly` and `gmail.readonly`.
- Implement a second `GoogleTokenProvider`, selected with `TOKEN_MODE`. It uses `jose` to sign a short-lived RS256 JWT with header `typ: token-vault-req+jwt` and claims `sub` (Auth0 user ID), `aud` (tenant URL with trailing slash), `iss` (client ID), `iat`, `exp`, a unique `jti`, and `audit_context`. Tokens over 60 seconds old are rejected. Take the exact `subject_token_type` from the docs.
- `audit_context` is written to Auth0 logs, so use a fixed phrase with no personal data.
- **Done when:** a scan succeeds for a connection with no stored refresh token, or `FINDINGS.md` explains why it cannot. Compare both modes, including the risk: one private key can access every connected mailbox, limited by IP and scope.

## 8. Findings to report

Write `FINDINGS.md` with results, evidence without personal data, and a recommendation for each:

1. Did login, connect and refresh token work with one client?
2. How can we choose between several mailboxes for one user, given that `login_hint` with the mailbox address fails?
3. Refresh token or Privileged Worker for production?
4. Anything in this plan that was wrong.
5. What was not tested live: at least access revoked at Google, reconnecting, disconnecting, tokens past one hour, several mailboxes per user, and recovery after a crash or downtime.

## 9. Before production

Not work for this POC, but include these in `FINDINGS.md`:

- **Google's AI rules change on 2027-02-01.** The [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools/) requires tools driven by an AI agent or model, or that systematically retrieve user data for one, to use Google's MCP servers instead of the Gmail API. Whether Clara's feature falls under this needs a Legal/Security answer.
- Inbox-only scanning misses invoices that a user's filters archive. Compare it with `has:attachment -in:sent` and no label before launch.
- Google restricted-scope verification and CASA are on the critical path.
- Host and owning team for the real service are undecided ([TRA-5279](https://linear.app/claratech/issue/TRA-5279)). The recommended owner's services are Java, so this Node code would probably be rewritten.
- Users will probably need to reconnect after the Auth0 tenant merge.
- Retention of message IDs needs a policy.

## 10. References

- [POC findings: Gmail via Auth0 Token Vault](https://app.notion.com/p/43011d068efc8171b514c13f3738c776)
- [Pipeline brainstorm](https://app.notion.com/p/43311d068efc80b68a31dea29b2b7544) (draft)
- [Gmail messages.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list), [quotas](https://developers.google.com/workspace/gmail/api/reference/quota)
- [Auth0 refresh token exchange](https://auth0.com/docs/secure/call-apis-on-users-behalf/token-vault/refresh-token-exchange-with-token-vault)
- Background skill, if available: `email-invoice-match` in `~/.claude/skills`

Where this plan and the Notion pages disagree, follow this plan and mention it in `FINDINGS.md`.
