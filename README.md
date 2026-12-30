# gmail-inbox-poc

Local proof of concept for Clara's Email Invoice Match Agent.

## Purpose

Cardholders often receive invoices by email, then have to find and upload them by hand as evidence for their card transactions. Clara wants to find those invoices in the cardholder's Gmail and attach them automatically.

This POC covers the first two steps:

| Step | Ticket | Question |
|---|---|---|
| Connect | [TRA-5280](https://linear.app/claratech/issue/TRA-5280) | Can we connect a Gmail mailbox read-only through Auth0 Token Vault, and access it later without the user present? |
| Scan | [TRA-5281](https://linear.app/claratech/issue/TRA-5281) | Can we find new mail with attachments without missing or duplicating messages? |

It does not read email content, download attachments, detect invoices or match transactions. It is not production code: use test mailboxes and a non-production Auth0 tenant only.

## Status

| Phase | Status |
|---|---|
| 0. Project setup | Built |
| 1. Mailbox scan | Built, tested against a fake Gmail |
| 2. Gmail connection through Auth0 | Built, tested against a fake Auth0. Live connection not tested yet |
| 3. Access without stored user tokens | Not started |

With Auth0 variables unset, auth/connect routes stay disabled and scanning that needs tokens is disabled.

## What it does

The app scans each connected mailbox for new inbox mail with attachments, and saves the Gmail message and thread IDs in Postgres.

```
Timer or manual request
  -> Scanner          lock the mailbox, choose the time window
  -> Token provider   get a Google access token from Auth0
  -> Gmail client     list matching messages, page by page
  -> Postgres         save new IDs, then move the watermark
```

- **Time window:** the first scan covers the last 7 days. Later scans start 10 minutes before the watermark, which is the start time of the last successful scan.
- **No duplicates:** each message is saved once per mailbox, even when windows overlap.
- **Recovery:** the watermark moves only after every page is saved, so a failed scan is repeated.
- **Schedule:** when enabled, it polls every 5 minutes and runs a wider 24-hour sweep once a day.
- **Errors:** rate limits, timeouts and server errors are retried. If access was revoked or is insufficient, the mailbox becomes `needs_reconnect` and is no longer scanned.

### Data stored

| Table | Contents |
|---|---|
| `mailbox_connection` | Mailbox address, Auth0 user ID, status, watermark, and later the encrypted Auth0 refresh token |
| `mailbox_message` | Gmail message and thread IDs |
| `scan_run` | Result, counts and error code of each scan |

Subjects, senders, bodies and attachments are never stored.

## Run locally

Requires Node.js 24 and Docker.

```sh
nvm use
npm install
docker compose up -d
npm run db:migrate
npm start
```

Open `http://localhost:8080` (use `localhost`, not `127.0.0.1`, for Auth0 callback cookie matching).

The app starts without a `.env`, but connecting Gmail needs one with the Auth0 values. Copy `.env.example` to `.env`, fill it in, and never commit it. See section 3 of [`PLAN.md`](PLAN.md) for the Auth0 and Google setup.

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | Local Postgres from `compose.yaml` | Database connection |
| `SCAN_ENABLED` | `false` | Turn on scheduled scans; also needs the Auth0 settings |
| `SCAN_INTERVAL_MINUTES` | `5` | Time between polls |
| `AUTH0_CONNECTION` | `google-inbox-readonly` | Auth0 connection for Gmail (Phase 2) |
| `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`, `TOKEN_ENCRYPTION_KEY` | None | Phase 2. Set all four or none |
| `TOKEN_MODE` | `refresh-token` | How Google tokens are obtained (Phases 2 and 3) |

## Try it

Requires `jq` and the Auth0 values in `.env`.

1. Open `http://localhost:8080`, click **Connect mailbox**, log in and approve Gmail access. The first scan runs right away and covers the last 7 days.
2. Send that mailbox an email with an attachment, then scan it. This uses the most recently connected mailbox:

   ```sh
   ID=$(curl -s localhost:8080/api/connections | jq -r '.[0].id')
   curl -s -X POST localhost:8080/api/connections/$ID/scan | jq
   ```

   A successful scan shows `"skipped": false` and no `code`.
3. Check the latest scans:

   ```sh
   docker compose exec postgres psql -U gmail_poc -d gmail_poc \
     -c "select trigger, status, listed, inserted, error_code from scan_run order by started_at desc limit 5"
   ```

   `listed` is how many messages Gmail returned, and `inserted` is how many were new.

To scan automatically, set `SCAN_ENABLED=true` in `.env` and restart the app.

## Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /` | Minimal page with connect link and connection status |
| `GET /auth/login` | Start Auth0 login/connect flow |
| `GET /auth/callback` | Auth0 login callback |
| `GET /connect/callback` | Token Vault connect callback |
| `GET /api/connections` | List mailboxes and their status |
| `POST /api/connections/:id/scan` | Scan one mailbox now |
| `POST /api/connections/:id/disconnect` | Revoke and disconnect mailbox |

## Log events (Phase 2.1)

These structured events are emitted without tokens, email addresses, Auth0 user IDs, authorization codes, or raw upstream responses.

| Event | Level | Fields |
|---|---|---|
| `google_token_requested` | info | `connectionId` (not on connect), `reason` (`not_cached`, `expiring`, `rejected_by_gmail`, `connect`) |
| `google_token_received` | info | `connectionId` (not on connect), `expiresInSeconds` |
| `google_token_failed` | warn | `connectionId` (not on connect), `code` |
| `connection_needs_reconnect` | warn | `connectionId`, `code` |
| `scan_finished` | info/warn | `connectionId`, `runId`, `trigger`, `status`, `pages`, `listed`, `inserted`, `durationMs`, `code` on failures |
| `scan_skipped` | info | `connectionId`, `trigger`, `reason` (`locked`, `not_active`) |

## Development

| Command | Purpose |
|---|---|
| `npm run dev` | Run and restart on changes |
| `npm run check` | Typecheck and run all tests (needs Docker) |
| `npm run typecheck` | Typecheck only |
| `npm test` | Tests only |

| Path | Contents |
|---|---|
| `src/scan/` | Scan logic, retries and schedule |
| `src/gmail/` | Gmail API client |
| `src/token/` | Token providers |
| `src/db/` | Database queries and migration runner |
| `migrations/` | Database schema |

## Known limits

- One mailbox per Auth0 user. Auth0 rejects the mailbox address as `login_hint` for this connection, so we cannot choose between several. If Auth0 returns a token for another mailbox, the scan stops with `mailbox_mismatch`.
- Disconnect removes the account from Auth0 only in the same browser session that connected it, and before that session's Auth0 token expires. Otherwise the response shows `"failedStep": "auth0_delete"`, and the account must be removed in Auth0.
- Sessions are kept in memory, so restarting the app in the middle of a login means starting again.

## Encryption key in production

The app encrypts each user's Auth0 refresh token before saving it in Postgres. For the POC, the key (`TOKEN_ENCRYPTION_KEY`) is in `.env`. Production needs a safer place for it, which is not decided yet:

- **AWS Parameter Store (`SecureString`):** the app loads the key at startup. This needs almost no code changes, but the key is in the app's memory.
- **AWS KMS directly:** the main key never leaves KMS and each call can be logged. This needs a new `TokenCipher`.

Security and Infra need to confirm whether Parameter Store is enough. If Phase 3 works, there would be no user tokens to encrypt, only a private signing key to protect.

## More information

- [`PLAN.md`](PLAN.md): full design, Auth0 setup and remaining phases
- [`AGENTS.md`](AGENTS.md): rules for coding agents
