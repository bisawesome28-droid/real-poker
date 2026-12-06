-- Real Poker: private helpers, immutability guards, profile bootstrap.
-- app_private is NOT exposed through the API. Every function pins search_path.

-- ---------------------------------------------------------------- identity
create or replace function app_private.require_user() returns uuid
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := auth.uid();
begin
  if u is null then raise exception 'Please sign in first.' using errcode = '28000'; end if;
  if not exists (select 1 from public.profiles where id = u and account_status = 'active') then
    raise exception 'This account is not active.' using errcode = '42501';
  end if;
  return u;
end $$;

create or replace function app_private.require_verified_user() returns uuid
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  if not exists (select 1 from auth.users where id = u and email_confirmed_at is not null) then
    raise exception 'Please verify your email address first.' using errcode = '42501';
  end if;
  return u;
end $$;

create or replace function app_private.fail(msg text) returns void language plpgsql as $$
begin raise exception '%', msg using errcode = 'P0001'; end $$;

-- ---------------------------------------------------------------- money
create or replace function app_private.check_amount(p_cents bigint, p_allow_zero boolean) returns void
language plpgsql immutable as $$
begin
  if p_cents is null then raise exception 'Amount is required.'; end if;
  if p_cents < 0 then raise exception 'Amounts cannot be negative.'; end if;
  if p_cents = 0 and not p_allow_zero then raise exception 'Amount must be greater than $0.00.'; end if;
  if p_cents % 25 <> 0 then raise exception 'Amounts must be in 25-cent increments.'; end if;
  if p_cents > 100000000 then raise exception 'Amount exceeds the $1,000,000.00 limit.'; end if;
end $$;

create or replace function app_private.fmt(p_cents bigint, p_signed boolean default false) returns text
language sql immutable as $$
  select case when p_signed and p_cents > 0 then '+' when p_cents < 0 then '-' else '' end
      || '$' || to_char(abs(p_cents) / 100, 'FM999,999,999,990') || '.' || lpad((abs(p_cents) % 100)::text, 2, '0')
$$;

create or replace function app_private.entry_label(p_type text) returns text language sql immutable as $$
  select case p_type when 'buy_in' then 'buy-in' when 'rebuy' then 'rebuy' when 'cash_out' then 'cash-out' else p_type end
$$;

-- ---------------------------------------------------------------- notifications / audit
create or replace function app_private.notify(
  p_recipient uuid, p_type text, p_title text, p_message text, p_route text,
  p_entity_type text default null, p_entity_id uuid default null, p_dedupe text default null)
returns void language sql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  insert into public.notifications(recipient_id, notification_type, title, message, route,
                                   related_entity_type, related_entity_id, dedupe_key)
  values (p_recipient, p_type, p_title, p_message, p_route, p_entity_type, p_entity_id, p_dedupe)
  on conflict (recipient_id, dedupe_key) do nothing;
$$;

create or replace function app_private.audit(p_actor uuid, p_entity_type text, p_entity_id uuid, p_action text, p_meta jsonb default null)
returns void language sql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  insert into public.audit_logs(actor_id, entity_type, entity_id, action, metadata)
  values (p_actor, p_entity_type, p_entity_id, p_action, p_meta);
$$;

create or replace function app_private.display_name(p_user uuid) returns text
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select coalesce((select display_name from public.profiles where id = p_user), 'A player')
$$;

-- ---------------------------------------------------------------- relationships / permissions
create or replace function app_private.league_role(p_league uuid, p_user uuid) returns text
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select role from public.league_memberships
   where league_id = p_league and user_id = p_user and membership_status = 'active'
$$;

create or replace function app_private.is_league_member(p_league uuid, p_user uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select exists (select 1 from public.league_memberships
                  where league_id = p_league and user_id = p_user and membership_status = 'active')
$$;

create or replace function app_private.is_league_admin(p_league uuid, p_user uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select coalesce(app_private.league_role(p_league, p_user) in ('owner','moderator'), false)
$$;

create or replace function app_private.is_session_admin(p_session uuid, p_user uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select exists (select 1 from public.session_administrators
                  where session_id = p_session and user_id = p_user and scope = 'full' and revoked_at is null)
$$;

create or replace function app_private.is_session_verifier(p_session uuid, p_user uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select exists (select 1 from public.session_administrators
                  where session_id = p_session and user_id = p_user and revoked_at is null)
$$;

create or replace function app_private.is_session_participant(p_session uuid, p_user uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select exists (select 1 from public.session_participants where session_id = p_session and user_id = p_user)
$$;

-- Can p_verifier verify a financial entry belonging to p_owner in p_session?
-- Never self-verification. Full admins verify anyone else; narrow verifiers verify admin-owned entries only.
create or replace function app_private.can_verify(p_session uuid, p_verifier uuid, p_owner uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select p_verifier <> p_owner and (
    app_private.is_session_admin(p_session, p_verifier)
    or (app_private.is_session_verifier(p_session, p_verifier) and app_private.is_session_admin(p_session, p_owner)))
$$;

create or replace function app_private.can_view_entry(p_entry uuid, p_user uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select exists (
    select 1 from public.financial_entries e
      join public.session_participants p on p.id = e.session_participant_id
     where e.id = p_entry
       and (p.user_id = p_user
            or app_private.is_session_admin(e.session_id, p_user)
            or (app_private.is_session_verifier(e.session_id, p_user) and app_private.is_session_admin(e.session_id, p.user_id))))
$$;

-- Users with a legitimate shared relationship (league, session, or payment) may see each other's ordinary profile.
create or replace function app_private.shares_relationship(p_a uuid, p_b uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select p_a = p_b
    or exists (select 1 from public.league_memberships a join public.league_memberships b on a.league_id = b.league_id
                where a.user_id = p_a and b.user_id = p_b and a.membership_status = 'active' and b.membership_status = 'active')
    or exists (select 1 from public.session_participants a join public.session_participants b on a.session_id = b.session_id
                where a.user_id = p_a and b.user_id = p_b)
    or exists (select 1 from public.sessions s where s.status <> 'draft' and
                ((s.host_id = p_a and app_private.is_session_participant(s.id, p_b)) or
                 (s.host_id = p_b and app_private.is_session_participant(s.id, p_a))))
    or exists (select 1 from public.session_join_requests r join public.sessions s on s.id = r.session_id
                where r.status = 'pending' and ((r.user_id = p_a and app_private.is_session_admin(s.id, p_b)) or (r.user_id = p_b and app_private.is_session_admin(s.id, p_a))))
    or exists (select 1 from public.league_join_requests r
                where r.status = 'pending' and ((r.user_id = p_a and app_private.is_league_admin(r.league_id, p_b)) or (r.user_id = p_b and app_private.is_league_admin(r.league_id, p_a))))
    or exists (select 1 from public.payment_obligations o
                where (o.sender_id = p_a and o.recipient_id = p_b) or (o.sender_id = p_b and o.recipient_id = p_a))
$$;

-- ---------------------------------------------------------------- active-session occupancy
create or replace function app_private.acquire_lock(p_user uuid, p_session uuid, p_role text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare v_existing uuid; v_name text;
begin
  insert into public.active_session_locks(user_id, session_id, roles) values (p_user, p_session, array[p_role])
  on conflict (user_id) do nothing;
  select session_id into v_existing from public.active_session_locks where user_id = p_user for update;
  if v_existing <> p_session then
    select name into v_name from public.sessions where id = v_existing;
    raise exception 'Already in an active game ("%"). Finish it before joining or hosting another.', v_name
      using errcode = 'P0001', hint = 'active_session:' || v_existing::text;
  end if;
  update public.active_session_locks
     set roles = (select array_agg(distinct r) from unnest(roles || p_role) r)
   where user_id = p_user;
end $$;

-- Release the user's lock on a session if nothing occupies them there anymore.
create or replace function app_private.sync_lock(p_user uuid, p_session uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare s public.sessions; v_occupied boolean;
begin
  select * into s from public.sessions where id = p_session;
  v_occupied := s.status in ('draft','open','closing','reconciliation') and (
       s.host_id = p_user
    or app_private.is_session_admin(p_session, p_user)
    or exists (select 1 from public.session_participants where session_id = p_session and user_id = p_user
                and status not in ('completed','left'))
    or exists (select 1 from public.financial_corrections where session_id = p_session and affected_user_id = p_user and status = 'pending'
                and exists (select 1 from public.active_session_locks l where l.user_id = p_user and l.session_id = p_session)));
  if not v_occupied then
    delete from public.active_session_locks where user_id = p_user and session_id = p_session;
  end if;
end $$;

-- ---------------------------------------------------------------- immutability guards
-- Finalized and cancelled sessions are terminal; settlement mode & banker are frozen after publication.
create or replace function app_private.guard_sessions() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'Sessions cannot be deleted.'; end if;
  if old.status in ('finalized','cancelled') then
    raise exception 'This session is % and permanently locked.', old.status;
  end if;
  if old.status <> 'draft' then
    if new.settlement_mode is distinct from old.settlement_mode then raise exception 'Settlement mode is locked after publication.'; end if;
    if new.banker_id is distinct from old.banker_id then raise exception 'Banker identity is locked after publication.'; end if;
    if new.host_id is distinct from old.host_id then raise exception 'Session host cannot change.'; end if;
    if new.league_id is distinct from old.league_id or new.session_type is distinct from old.session_type then
      raise exception 'Session type is locked after publication.'; end if;
  end if;
  return new;
end $$;
create trigger sessions_guard before update or delete on public.sessions
  for each row execute function app_private.guard_sessions();

-- Rows that hang off a session become immutable once it is finalized/cancelled.
create or replace function app_private.guard_session_children() returns trigger language plpgsql as $$
declare v_session uuid; v_status text;
begin
  if tg_table_name = 'playing_intervals' then
    select p.session_id into v_session from public.session_participants p where p.id = old.session_participant_id;
  elsif tg_table_name = 'reconciliation_adjustments' then
    select r.session_id into v_session from public.reconciliations r where r.id = old.reconciliation_id;
  else
    v_session := old.session_id;
  end if;
  select status into v_status from public.sessions where id = v_session;
  if tg_op = 'DELETE' then raise exception 'Financial records cannot be deleted.'; end if;
  if v_status in ('finalized','cancelled') then
    raise exception 'Financial records of a % session are permanently locked.', v_status;
  end if;
  return new;
end $$;
create trigger financial_entries_guard before update or delete on public.financial_entries
  for each row execute function app_private.guard_session_children();
create trigger playing_intervals_guard before update or delete on public.playing_intervals
  for each row execute function app_private.guard_session_children();
create trigger financial_corrections_guard before update or delete on public.financial_corrections
  for each row execute function app_private.guard_session_children();
create trigger session_participants_guard before update or delete on public.session_participants
  for each row execute function app_private.guard_session_children();
create trigger reconciliation_adjustments_guard before update or delete on public.reconciliation_adjustments
  for each row execute function app_private.guard_session_children();

create or replace function app_private.guard_reconciliations() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or old.status = 'accepted' then raise exception 'Accepted reconciliations are permanently locked.'; end if;
  if old.status = 'stale' then raise exception 'Stale reconciliations cannot change.'; end if;
  if (new.total_buy_ins_cents, new.total_cash_outs_cents, new.discrepancy_cents, new.participant_count, new.financial_record_version)
     is distinct from (old.total_buy_ins_cents, old.total_cash_outs_cents, old.discrepancy_cents, old.participant_count, old.financial_record_version) then
    raise exception 'Reconciliation figures are immutable.'; end if;
  return new;
end $$;
create trigger reconciliations_guard before update or delete on public.reconciliations
  for each row execute function app_private.guard_reconciliations();

create or replace function app_private.deny_change() returns trigger language plpgsql as $$
begin raise exception '% records are immutable.', tg_table_name; end $$;
create trigger finalized_results_immutable before update or delete on public.finalized_player_results
  for each row execute function app_private.deny_change();
create trigger payment_events_immutable before update or delete on public.payment_events
  for each row execute function app_private.deny_change();
create trigger audit_logs_immutable before update or delete on public.audit_logs
  for each row execute function app_private.deny_change();
create trigger reliability_overrides_immutable before update or delete on public.reliability_evaluation_overrides
  for each row execute function app_private.deny_change();

create or replace function app_private.guard_payments() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'Payment obligations cannot be deleted.'; end if;
  if (new.amount_cents, new.sender_id, new.recipient_id, new.session_id, new.payment_category, new.created_at, new.due_at, new.generation_key)
     is distinct from (old.amount_cents, old.sender_id, old.recipient_id, old.session_id, old.payment_category, old.created_at, old.due_at, old.generation_key) then
    raise exception 'Payment obligation terms are immutable.';
  end if;
  if old.status = 'cancelled' then raise exception 'Cancelled obligations cannot change.'; end if;
  if new.first_marked_sent_at is distinct from old.first_marked_sent_at and old.first_marked_sent_at is not null then
    raise exception 'First sent-claim timestamp is immutable.';
  end if;
  return new;
end $$;
create trigger payment_obligations_guard before update or delete on public.payment_obligations
  for each row execute function app_private.guard_payments();

-- ---------------------------------------------------------------- profile bootstrap
create or replace function app_private.username_ok(p_username text) returns boolean language sql immutable as $$
  select p_username ~ '^[A-Za-z0-9_]{3,20}$'
     and lower(p_username) !~ '(fuck|shit|cunt|nigg|fag|retard|whore|slut|nazi|admin|realpoker|support|moderator)'
$$;

create or replace function app_private.handle_new_user() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare v_username text := trim(coalesce(new.raw_user_meta_data->>'username', ''));
        v_display text := trim(coalesce(new.raw_user_meta_data->>'display_name', ''));
begin
  if not app_private.username_ok(v_username) then
    raise exception 'Choose a username of 3-20 letters, numbers or underscores.';
  end if;
  if v_display = '' then v_display := v_username; end if;
  insert into public.profiles(id, username, display_name) values (new.id, v_username, left(v_display, 40));
  return new;
exception when unique_violation then
  raise exception 'That username is already taken.';
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function app_private.handle_new_user();
