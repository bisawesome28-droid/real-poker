-- Real Poker: core schema
-- All money is stored as integer cents (bigint). All timestamps are timestamptz (UTC).
-- Mutations happen only through SECURITY DEFINER functions (see later migrations);
-- client roles receive SELECT on a subset of tables, filtered by RLS.

create schema if not exists app_private;
revoke all on schema app_private from public;

-- ---------------------------------------------------------------- profiles
create table public.profiles (
  id uuid primary key references auth.users(id) on delete restrict,
  username text not null,
  display_name text not null,
  account_status text not null default 'active'
    check (account_status in ('active','deletion_requested','deleted')),
  last_session_settings jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint username_format check (username ~ '^[A-Za-z0-9_]{3,20}$' or account_status <> 'active'),
  constraint display_name_len check (char_length(display_name) between 1 and 40)
);
create unique index profiles_username_ci on public.profiles (lower(username));

create table public.user_payment_details (
  user_id uuid not null references public.profiles(id) on delete cascade,
  provider text not null check (provider in ('venmo','zelle','cashapp','paypal','other')),
  payment_identifier text not null check (char_length(payment_identifier) between 1 and 80),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, provider)
);

-- ---------------------------------------------------------------- leagues
create table public.leagues (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id),
  name text not null check (char_length(name) between 1 and 30),
  accent_color text not null default 'red'
    check (accent_color in ('red','blue','green','purple','gold','orange','teal','silver')),
  invite_token text not null unique default replace(gen_random_uuid()::text,'-','') || replace(gen_random_uuid()::text,'-',''),
  admission_mode text not null default 'approval' check (admission_mode in ('auto','approval')),
  financial_sharing_enabled boolean not null default false,
  status text not null default 'active' check (status in ('active','archived')),
  created_at timestamptz not null default now(),
  archived_at timestamptz
);
create index leagues_owner on public.leagues(owner_id) where status = 'active';

create table public.league_memberships (
  id uuid primary key default gen_random_uuid(),
  league_id uuid not null references public.leagues(id),
  user_id uuid not null references public.profiles(id),
  role text not null default 'member' check (role in ('owner','moderator','member')),
  membership_status text not null default 'active'
    check (membership_status in ('active','left','removed','banned')),
  financial_sharing_enabled boolean not null default false,
  joined_at timestamptz not null default now(),
  left_at timestamptz,
  unique (league_id, user_id)
);
create index league_memberships_user on public.league_memberships(user_id, membership_status);
-- exactly one active owner per league
create unique index league_one_owner on public.league_memberships(league_id)
  where role = 'owner' and membership_status = 'active';

create table public.league_membership_events (
  id uuid primary key default gen_random_uuid(),
  league_id uuid not null references public.leagues(id),
  user_id uuid not null references public.profiles(id),
  actor_id uuid references public.profiles(id),
  event_type text not null check (event_type in
    ('admitted','left','removed','banned','unbanned','role_changed','ownership_transferred')),
  detail jsonb,
  created_at timestamptz not null default now()
);
create index league_membership_events_league on public.league_membership_events(league_id, created_at);

create table public.league_join_requests (
  id uuid primary key default gen_random_uuid(),
  league_id uuid not null references public.leagues(id),
  user_id uuid not null references public.profiles(id),
  status text not null default 'pending' check (status in ('pending','approved','rejected','cancelled')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references public.profiles(id)
);
create unique index league_join_requests_one_pending on public.league_join_requests(league_id, user_id)
  where status = 'pending';

create table public.league_ownership_transfers (
  id uuid primary key default gen_random_uuid(),
  league_id uuid not null references public.leagues(id),
  from_user uuid not null references public.profiles(id),
  to_user uuid not null references public.profiles(id),
  status text not null default 'pending' check (status in ('pending','accepted','declined','cancelled')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index league_transfer_one_pending on public.league_ownership_transfers(league_id) where status = 'pending';

create table public.league_dashboard_settings (
  league_id uuid primary key references public.leagues(id),
  default_period text not null default 'lifetime'
    check (default_period in ('last','week','month','year','lifetime')),
  modules jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id)
);

-- ---------------------------------------------------------------- sessions
create table public.sessions (
  id uuid primary key default gen_random_uuid(),
  league_id uuid references public.leagues(id),
  host_id uuid not null references public.profiles(id),
  banker_id uuid references public.profiles(id),
  name text not null check (char_length(name) between 1 and 60),
  session_type text not null check (session_type in ('league','standalone')),
  settlement_mode text not null check (settlement_mode in ('direct','banker')),
  admission_mode text not null default 'approval' check (admission_mode in ('auto','approval')),
  status text not null default 'draft'
    check (status in ('draft','open','closing','reconciliation','finalized','cancelled')),
  invite_token text unique,
  published_at timestamptz,
  started_at timestamptz,
  scheduled_close_at timestamptz,
  close_warning_sent_at timestamptz,
  closed_at timestamptz,
  close_reason text,
  playing_ended_at timestamptz,
  finalized_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  financial_version integer not null default 0,
  constraint league_link check ((session_type = 'league') = (league_id is not null)),
  constraint banker_is_host check (
    (settlement_mode = 'direct' and banker_id is null) or
    (settlement_mode = 'banker' and (status = 'draft' or banker_id = host_id))),
  constraint published_has_token check (status = 'draft' or (invite_token is not null and published_at is not null))
);
create index sessions_league on public.sessions(league_id, status);
create index sessions_due on public.sessions(scheduled_close_at) where status = 'open';
create index sessions_host on public.sessions(host_id, status);

create table public.session_extensions (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id),
  extended_by uuid not null references public.profiles(id),
  previous_close_at timestamptz,
  new_close_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table public.session_administrators (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id),
  user_id uuid not null references public.profiles(id),
  scope text not null check (scope in ('full','host_entry_verifier')),
  assigned_by uuid references public.profiles(id),
  assigned_at timestamptz not null default now(),
  revoked_at timestamptz
);
create unique index session_admin_active on public.session_administrators(session_id, user_id) where revoked_at is null;
create index session_admin_user on public.session_administrators(user_id) where revoked_at is null;

create table public.session_join_requests (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id),
  user_id uuid not null references public.profiles(id),
  status text not null default 'pending' check (status in ('pending','approved','rejected','cancelled')),
  created_at timestamptz not null default now(),
  resolved_by uuid references public.profiles(id),
  resolved_at timestamptz,
  resolution_note text
);
create unique index session_join_one_pending on public.session_join_requests(session_id, user_id) where status = 'pending';

create table public.session_participants (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id),
  user_id uuid not null references public.profiles(id),
  status text not null default 'joined' check (status in
    ('joined','buyin_pending','playing','cashout_required','cashout_pending','cashout_rejected','completed','left')),
  joined_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (session_id, user_id)
);
create index session_participants_user on public.session_participants(user_id);

create table public.active_session_locks (
  user_id uuid primary key references public.profiles(id),
  session_id uuid not null references public.sessions(id),
  roles text[] not null default '{}',
  acquired_at timestamptz not null default now()
);
create index active_session_locks_session on public.active_session_locks(session_id);

create table public.playing_intervals (
  id uuid primary key default gen_random_uuid(),
  session_participant_id uuid not null references public.session_participants(id),
  effective_started_at timestamptz not null,
  effective_ended_at timestamptz,
  started_by_entry uuid,
  ended_by_entry uuid,
  created_at timestamptz not null default now(),
  check (effective_ended_at is null or effective_ended_at >= effective_started_at)
);
-- at most one open interval per participant
create unique index playing_intervals_one_open on public.playing_intervals(session_participant_id)
  where effective_ended_at is null;

create table public.financial_entries (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id),
  session_participant_id uuid not null references public.session_participants(id),
  playing_interval_id uuid references public.playing_intervals(id),
  entry_type text not null check (entry_type in ('buy_in','rebuy','cash_out')),
  original_amount_cents bigint not null,
  effective_amount_cents bigint not null,
  verification_status text not null default 'pending'
    check (verification_status in ('pending','awaiting_player','verified','rejected','withdrawn')),
  submitted_by uuid not null references public.profiles(id),
  submitted_at timestamptz not null default now(),
  on_behalf boolean not null default false,
  replaces_entry_id uuid references public.financial_entries(id),
  verified_by uuid references public.profiles(id),
  verified_at timestamptz,
  player_confirmed_at timestamptz,
  rejection_reason text,
  effective_at timestamptz,
  version integer not null default 1,
  idempotency_key uuid not null,
  constraint amounts_valid check (
    original_amount_cents >= 0 and effective_amount_cents >= 0
    and original_amount_cents % 25 = 0 and effective_amount_cents % 25 = 0
    and original_amount_cents <= 100000000 and effective_amount_cents <= 100000000
    and (entry_type = 'cash_out' or (original_amount_cents > 0 and effective_amount_cents > 0))),
  unique (session_id, submitted_by, idempotency_key)
);
create index financial_entries_participant on public.financial_entries(session_participant_id, verification_status);
create index financial_entries_session_status on public.financial_entries(session_id, verification_status);

create table public.financial_corrections (
  id uuid primary key default gen_random_uuid(),
  financial_entry_id uuid not null references public.financial_entries(id),
  session_id uuid not null references public.sessions(id),
  entry_version integer not null,
  proposed_by uuid not null references public.profiles(id),
  affected_user_id uuid not null references public.profiles(id),
  original_effective_amount_cents bigint not null,
  proposed_amount_cents bigint not null check (proposed_amount_cents >= 0 and proposed_amount_cents % 25 = 0),
  reason text not null check (char_length(reason) between 3 and 300),
  status text not null default 'pending' check (status in ('pending','approved','rejected','withdrawn','stale')),
  created_at timestamptz not null default now(),
  resolved_by uuid references public.profiles(id),
  resolved_at timestamptz,
  check (proposed_by <> affected_user_id)
);
create unique index financial_corrections_one_pending on public.financial_corrections(financial_entry_id) where status = 'pending';
create index financial_corrections_affected on public.financial_corrections(affected_user_id, status);

create table public.reconciliations (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id),
  financial_record_version integer not null,
  total_buy_ins_cents bigint not null,
  total_cash_outs_cents bigint not null,
  discrepancy_cents bigint not null,
  participant_count integer not null check (participant_count > 0),
  status text not null default 'proposed' check (status in ('proposed','stale','accepted')),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  accepted_by uuid references public.profiles(id),
  accepted_at timestamptz,
  check (discrepancy_cents = total_buy_ins_cents - total_cash_outs_cents)
);
create unique index reconciliations_one_proposed on public.reconciliations(session_id) where status = 'proposed';
create unique index reconciliations_one_accepted on public.reconciliations(session_id) where status = 'accepted';

create table public.reconciliation_adjustments (
  id uuid primary key default gen_random_uuid(),
  reconciliation_id uuid not null references public.reconciliations(id),
  session_participant_id uuid not null references public.session_participants(id),
  total_buy_ins_cents bigint not null,
  total_cash_outs_cents bigint not null,
  adjustment_cents bigint not null,
  received_remainder_cent boolean not null default false,
  unique (reconciliation_id, session_participant_id)
);

create table public.finalized_player_results (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id),
  session_participant_id uuid not null references public.session_participants(id),
  user_id uuid not null references public.profiles(id),
  league_id uuid references public.leagues(id),
  total_buy_ins_cents bigint not null,
  total_cash_outs_cents bigint not null,
  adjustment_cents bigint not null,
  adjusted_cash_out_cents bigint not null,
  net_result_cents bigint not null,
  playing_duration_seconds integer not null check (playing_duration_seconds >= 0),
  session_activity_at timestamptz not null,
  finalized_at timestamptz not null default now(),
  unique (session_id, session_participant_id),
  check (adjusted_cash_out_cents = total_cash_outs_cents + adjustment_cents),
  check (net_result_cents = adjusted_cash_out_cents - total_buy_ins_cents)
);
create index finalized_results_user on public.finalized_player_results(user_id, league_id, session_activity_at);
create index finalized_results_league on public.finalized_player_results(league_id, session_activity_at);

-- ---------------------------------------------------------------- payments
create table public.payment_obligations (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id),
  league_id uuid references public.leagues(id),
  financial_entry_id uuid references public.financial_entries(id),
  sender_id uuid not null references public.profiles(id),
  recipient_id uuid not null references public.profiles(id),
  amount_cents bigint not null check (amount_cents > 0),
  payment_category text not null check (payment_category in
    ('direct_settlement','banker_upfront_buy_in','banker_cash_out','banker_funding_correction',
     'banker_refund','banker_shortfall')),
  status text not null default 'outstanding'
    check (status in ('outstanding','marked_sent','confirmed_received','disputed','cancelled')),
  created_at timestamptz not null default now(),
  due_at timestamptz not null,
  first_marked_sent_at timestamptz,
  last_marked_sent_at timestamptz,
  confirmed_received_at timestamptz,
  cancelled_at timestamptz,
  generation_key text not null,
  check (sender_id <> recipient_id),
  unique (session_id, generation_key)
);
create index payment_obligations_sender on public.payment_obligations(sender_id, status, created_at desc);
create index payment_obligations_recipient on public.payment_obligations(recipient_id, status, created_at desc);
create index payment_obligations_due on public.payment_obligations(due_at) where status in ('outstanding','marked_sent','disputed');

create table public.payment_events (
  id uuid primary key default gen_random_uuid(),
  payment_obligation_id uuid not null references public.payment_obligations(id),
  actor_id uuid references public.profiles(id),
  event_type text not null,
  from_status text,
  to_status text,
  note text,
  created_at timestamptz not null default now()
);
create index payment_events_obligation on public.payment_events(payment_obligation_id, created_at);

create table public.payment_disputes (
  id uuid primary key default gen_random_uuid(),
  payment_obligation_id uuid not null references public.payment_obligations(id),
  created_by uuid not null references public.profiles(id),
  status text not null default 'open' check (status in ('open','resolved_received','closed')),
  explanation text check (explanation is null or char_length(explanation) <= 1000),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index payment_disputes_obligation on public.payment_disputes(payment_obligation_id);

create table public.reliability_appeals (
  id uuid primary key default gen_random_uuid(),
  payment_obligation_id uuid not null references public.payment_obligations(id),
  appellant_id uuid not null references public.profiles(id),
  reason_code text not null check (reason_code in ('received_not_confirmed','incorrect_response','duplicate_or_invalid','other')),
  explanation text check (explanation is null or char_length(explanation) <= 2000),
  reviewer_id uuid references public.profiles(id),
  status text not null default 'awaiting_reviewer'
    check (status in ('awaiting_reviewer','under_review','clarification_requested','rejected','approved_exclusion','resolved_by_parties')),
  resolution_reason text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  check (reviewer_id is null or reviewer_id <> appellant_id)
);
create unique index reliability_appeals_one_open on public.reliability_appeals(payment_obligation_id)
  where status in ('awaiting_reviewer','under_review','clarification_requested');

create table public.reliability_evaluation_overrides (
  id uuid primary key default gen_random_uuid(),
  payment_obligation_id uuid not null unique references public.payment_obligations(id),
  appeal_id uuid not null references public.reliability_appeals(id),
  approved_by uuid not null references public.profiles(id),
  reason text not null,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- notifications & audit
create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  recipient_id uuid not null references public.profiles(id),
  notification_type text not null,
  title text not null,
  message text not null,
  related_entity_type text,
  related_entity_id uuid,
  route text,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  dismissed_at timestamptz,
  dedupe_key text,
  unique (recipient_id, dedupe_key)
);
create index notifications_recipient on public.notifications(recipient_id, dismissed_at, created_at desc);

create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid,
  entity_type text not null,
  entity_id uuid,
  action text not null,
  metadata jsonb,
  created_at timestamptz not null default now()
);
create index audit_logs_entity on public.audit_logs(entity_type, entity_id);
