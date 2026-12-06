# Implementation checklist

Verification levels:

- **DB-tested**: covered by `npm run test:db`, which runs the real migrations on Postgres 16 as multiple authenticated users with RLS enforced.
- **E2E**: exercised through the real UI in headless Chrome against those migrations.
- **Implemented**: code exists and typechecks or loads, but has no dedicated automated test.

None of this has yet been run against a hosted Supabase project.

## Completed and tested

- **Accounts:** profile bootstrap from sign-up metadata, case-insensitive unique usernames, basic abuse filter, immutable UUID keys. (DB-tested, E2E)
- **League creation:** 5-active-league ownership limit, serialized against concurrent creation. (DB-tested)
- **League membership:**
  - Permanent QR/invite token.
  - Auto-join and host-approval admission, with no duplicate requests.
  - Pending applicants can't read the league. (DB-tested, E2E)
- **League roles:**
  - Owner, moderator and member permissions; moderators can't transfer ownership, and permissions don't cross leagues.
  - Remove and ban, with bans enforced even when scanning the QR code.
  - Ownership transfer requires acceptance.
  - Archiving. (DB-tested)
- **Session lifecycle:**
  - draft → open → closing → reconciliation → finalized, plus cancelled.
  - Settlement mode and banker are locked at publication (trigger-enforced).
  - Auto-close when everyone has cashed out, host End, and the deadline via scheduler.
  - 2-hour extensions are recorded. (DB-tested, E2E)
- **One active game per account:** a lock table with a unique user. Concurrent joins produce exactly one success. Hosts stay occupied until finalized or cancelled; players are released after a verified final cash-out. (DB-tested)
- **Entries and verification:**
  - Buy-ins, rebuys and cash-outs; 25¢ increments; 1000× cash-out cap; `$0` cash-out allowed.
  - Idempotency keys; identical legitimate rebuys still allowed.
  - Stale-version rejection.
  - No self-verification; narrow host-entry verifier role. (DB-tested, E2E)
- **Corrections:**
  - Admin proposes, the affected player approves.
  - Original amount kept; stale detection.
  - Pending corrections block finalization. (DB-tested)
- **Missing cash-out:** never assumed to be `$0`. The host may propose an amount, which the player must confirm. (DB-tested)
- **Reconciliation:**
  - Equal split; random remainder cents persisted per record version; stale previews rejected.
  - Negative adjusted cash-outs preserved.
  - Invariants checked inside finalization.
  - Randomized property test: 12 random sessions, both modes. (DB-tested, E2E)
- **Finalization:** single transaction, idempotent retry, locks released. Finalized data is immutable even to privileged code. (DB-tested)
- **Direct settlement:** greedy matching with at most n−1 transfers; each player's net obligations equal their result. (DB-tested, E2E)
- **Banker settlement:**
  - Upfront obligation per buy-in; banker receipt required before verification.
  - Funding corrections and refunds.
  - Payouts equal the adjusted cash-out; shortfall obligations; no self-payment. (DB-tested)
- **Payments:**
  - "I paid" → confirm or "Not received" (dispute). Senders can't confirm their own payments.
  - Recipient contacts are shown only to the sender while unresolved. (DB-tested, E2E)
- **Reliability score:**
  - 24h grace; 24h review window anchored to the *first* sent-claim; rolling 12 months.
  - Old unresolved obligations always count; late confirmation recovers the score.
  - New Player below 5 evaluated obligations. (DB-tested)
- **Appeals:**
  - Independent owner/mod reviewer; involved parties blocked.
  - Exclusion never marks money as received; case access is logged. (DB-tested)
- **Privacy:**
  - Live entries hidden from other players and from league owners who aren't session admins.
  - Two-level sharing; complete exclusion of non-sharing players.
  - Sessions with exactly one hidden result are withheld so it can't be recovered by subtraction.
  - Retroactive opt-out.
  - Direct table writes denied. (DB-tested)
- **Statistics:**
  - P&L, win rate (break-even isn't a win), hours, P&L per hour (dash at zero hours), average, largest win and loss.
  - Standalone and unfinalized sessions excluded. (DB-tested, E2E)

## Implemented, untested

- **Notification persistence:** stored in the DB with dedupe keys, plus a dismissible banner and a notification center.
- **Realtime:** RLS-filtered `postgres_changes` on notifications, sessions and payment_obligations triggers a refetch. The active session and session view also poll every 10–20 seconds as a fallback.
- **League dashboard:** 12 modules, owner enable/disable and ordering, default period, member period filters, membership growth.
- **Auth screens:** password reset, email change, password change.
- **Account deletion request:** anonymizes the profile, removes payment contacts, keeps financial records.
- **Remembered session settings:** the host's last session settings pre-fill the create form.
- **Co-administrator takeover:** league owners and mods can claim administration. They must be free of other games, and the banker identity is never transferred.

## Partial

- **Payment disputes:**
  - Recorded and resolved when the recipient later confirms receipt.
  - There is no separate reviewer workflow for disputes themselves; reviewers only handle *reliability appeals*.
- **Appeals without an available reviewer** (standalone sessions, or no independent moderator) stay preserved as `awaiting_reviewer`. Nothing yet reassigns them when a reviewer later becomes available, or when the assigned reviewer leaves the league.
- **Appeal evidence:** written explanations only; there are no file attachments, which the spec allows.
- **Account deletion:** the auth user record is not removed. This needs an admin/service process plus the retention policy.

## Remaining (not built)

- Configurable jurisdiction and minimum-age eligibility controls (spec §47).
- Audited correction workflow for *playing-time* timestamps (spec §17.4). Playing time currently uses server timestamps only.
- Custom rate limiting on invitation lookups. The project relies on Supabase API rate limits and 244-bit random tokens.
- A one-step "amend pending entry" action (it is withdraw + resubmit today), and an explicit message for standalone sessions whose host is unavailable.
- Bundle code-splitting (the production bundle is about 1.0 MB before gzip, 298 kB gzipped).

## Known limitations

- **Profanity filter:** a minimal regex list.
- **Scheduler fallback:** without `pg_cron`, deadlines and overdue notices run only when a client opens the app, which calls `process_due_sessions()`.
- **Notification banner:** the persistent banner shows the most recent unread notification only.

## Required external configuration

- **Supabase project:** apply the migrations.
- **`pg_cron`:** enable it.
- **Auth:**
  - Email confirmation on.
  - Site URL and redirect URLs set.
  - SMTP provider for production email.
- **Static hosting** with SPA fallback and the two `VITE_` env vars.
- **Before any public real-money use:**
  - Legal review per jurisdiction.
  - Age and location rules.
  - Supabase, hosting and payment-provider policy review.
  - A real privacy policy and terms (the in-app text is a labeled placeholder).
  - Data-retention policy.
  - Support/dispute process.
  - Security review.
