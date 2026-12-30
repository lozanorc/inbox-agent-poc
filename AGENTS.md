# gmail-inbox-poc

Local POC that connects a Gmail mailbox read-only through Auth0 Token Vault and scans it for new mail with attachments. `PLAN.md` is the spec: follow its phases in order.

## Working rules

- Finish and verify each phase's "Done when" before starting the next. Report what you ran and the result.
- Phases 0 and 1 need no credentials. Stop and ask the user before any step that needs section 3 setup.
- Do not change anything in "Decisions" or build anything "Out of scope" without asking.
- If an external API behaves differently from the plan, check the official docs, record it in `FINDINGS.md`, and stop if it affects the design. Do not work around it silently.
- Never mark a live check as passed without running it. Mocked tests are not evidence for live checks.
- Keep it small: no extra modules, frameworks or abstractions beyond the plan.

## Security

- Never log, print, commit or paste tokens, authorization codes, tickets, secrets, email addresses, message content or raw API error bodies. Log connection IDs, counts, status codes and safe error codes.
- Do not read or display `.env`. The user fills it in.
- Use test mailboxes and a non-production Auth0 tenant only.
- Do not change Auth0 or Google Cloud settings. Give the user the exact steps instead.
- Request `gmail.readonly` only.

## Commands

Available after Phase 0:

- Database: `docker compose up -d`
- Use Node 24: `nvm use`
- Migrate: `npm run db:migrate`
- Typecheck and test: `npm run check` (needs Docker)
- Run: `npm start`
