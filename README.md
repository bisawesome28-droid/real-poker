# Real Poker — Home games made easy.

A mobile-first web app for recording in-person poker nights: verified buy-ins and cash-outs, cent-exact reconciliation, permanent finalization, external payment-obligation tracking, payment reliability, leagues with privacy-controlled statistics.

Real Poker never hosts gameplay, accepts wagers, holds funds or moves money.

## Architecture

| Layer | What it is |
|---|---|
| Frontend | React 18 + TypeScript + Vite + Tailwind v4, React Router, TanStack Query, Recharts, `qrcode.react` |
| Backend | Supabase: Postgres, Auth, Realtime and `pg_cron` |
| Business logic | **All** consequential logic lives in Postgres `SECURITY DEFINER` functions (`supabase/migrations`). The client calls RPCs and never computes authoritative values. |
| Authorization | RLS is enabled on every table, deny by default. Clients have `SELECT` on a few tables (filtered by policies) and no direct writes, except their own payment contacts. Helpers live in the unexposed `app_private` schema. Every function pins `search_path`. |
| Immutability | Triggers block updates and deletes of finalized/cancelled session records, finalized results, accepted reconciliations, payment terms, payment events and audit logs. This applies to every role, including the functions themselves. |
| Money | Integer cents (`bigint`) everywhere. Buy-ins and cash-outs are multiples of 25¢. Adjustments and obligations may use single cents. |

Key files:

- `supabase/migrations/…01_schema.sql` — tables and constraints
- `…02_helpers.sql` — identity, permissions, active-game locks, immutability triggers, profile bootstrap
- `…03_accounts_leagues.sql` — leagues, admission, roles, bans, ownership transfer, archiving
- `…04_sessions.sql` — session state machine, admission, entries, verification, corrections, closing, scheduler
- `…05_finalization_payments.sql` — reconciliation, atomic finalization, settlement (direct greedy and banker), payments, reliability, appeals
- `…06_views_stats.sql` — authorization-shaped read models, personal stats, league dashboard with two-level privacy
- `…07_security.sql` — RLS policies, grants, realtime publication, cron job
- `src/` — the app (`pages/Session.tsx` holds the player and host game screens)
- `dbtest/` — database test suite, a local dev backend shim, and a Playwright end-to-end script

## Setup

1. **Create a Supabase project.**
2. **Apply the migrations,** either with `supabase link --project-ref <ref> && supabase db push`, or by pasting each file, in order, into the SQL editor.
3. **Enable `pg_cron`** (Database → Extensions), then re-run the last block of `…07_security.sql` if the extension wasn't enabled when you first ran it. The cron job closes expired sessions, sends 5-minute warnings and sends overdue-payment notices every minute.
4. **Configure Auth.**
   - Turn on email confirmation.
   - Set the Site URL to your deployed origin.
   - Add `<origin>/login*` and `<origin>/update-password` to the redirect allow-list.
5. **Set up `.env`:** run `cp .env.example .env`, then set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`. Only the public anon key goes here, never the service-role key.
6. **Install and run:** `npm install`, then `npm run dev`.

## Deploying

The app builds to static files with `npm run build` (output in `dist/`) and works on any static host (Vercel, Netlify, Cloudflare Pages). Configure the host for SPA routing, so that every path serves `index.html`. Set the two `VITE_` env vars in the host's settings.

**Do not deploy for public real-money use** until the legal, age/jurisdiction, provider-policy, privacy and security reviews are complete. See the checklist.

## Tests

```bash
npm test          # frontend unit tests (money parsing/formatting)
npm run test:db   # 16 database suites: run the real migrations on embedded Postgres 16 with RLS, as multiple users
npm run typecheck
```

End-to-end through the real UI, without a Supabase project:

```bash
node dbtest/devserver.mjs &          # local stand-in for Supabase Auth + RPC on :54321 (dev only)
printf 'VITE_SUPABASE_URL=http://localhost:54321\nVITE_SUPABASE_ANON_KEY=dev\n' > .env.local
npx vite --port 5173 &
pip install playwright && python3 dbtest/e2e.py /tmp/e2e   # writes screenshots
```

`dbtest/devserver.mjs` is a test shim. It auto-confirms emails, stores plaintext passwords in memory and implements only the endpoints the app uses. Never deploy it.

## Deploy on GitHub Pages (no local Node needed)

1. Create a **public** GitHub repo (free Pages requires public) and upload all files, including the hidden `.github` folder.
2. Repo **Settings → Secrets and variables → Actions → New repository secret**: add `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (anon public key only, never service_role).
3. Repo **Settings → Pages → Source: GitHub Actions**.
4. Push to `main` (or run the workflow manually in the Actions tab). The site appears at `https://<you>.github.io/<repo>/`.
5. In Supabase **Authentication → URL Configuration**: Site URL = that link, plus redirect URL `https://<you>.github.io/<repo>/**`.
