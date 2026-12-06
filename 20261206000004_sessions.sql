-- Real Poker: session lifecycle, admission, financial entries, verification, corrections.

-- ---------------------------------------------------------------- participant state machine
create or replace function app_private.refresh_participant(p_pid uuid) returns text
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare p public.session_participants; s public.sessions; v_iv uuid; v_status text; v_last_co text;
begin
  select * into p from public.session_participants where id = p_pid for update;
  select * into s from public.sessions where id = p.session_id;
  select id into v_iv from public.playing_intervals where session_participant_id = p_pid and effective_ended_at is null;
  if v_iv is not null then
    select verification_status into v_last_co from public.financial_entries
     where playing_interval_id = v_iv and entry_type = 'cash_out' and verification_status <> 'withdrawn'
     order by submitted_at desc limit 1;
    v_status := case when v_last_co in ('pending','awaiting_player') then 'cashout_pending'
                     when v_last_co = 'rejected' then 'cashout_rejected'
                     when s.status <> 'open' then 'cashout_required'
                     else 'playing' end;
  elsif exists (select 1 from public.financial_entries where session_participant_id = p_pid
                 and entry_type in ('buy_in','rebuy') and verification_status = 'pending') then
    v_status := 'buyin_pending';
  elsif exists (select 1 from public.financial_entries where session_participant_id = p_pid
                 and entry_type in ('buy_in','rebuy') and verification_status = 'verified') then
    v_status := 'completed';
  elsif p.status = 'left' then
    v_status := 'left';
  else
    v_status := 'joined';
  end if;
  if v_status is distinct from p.status then
    update public.session_participants set status = v_status,
           completed_at = case when v_status = 'completed' then now() else null end
     where id = p_pid;
  end if;
  perform app_private.sync_lock(p.user_id, p.session_id);
  return v_status;
end $$;

create or replace function app_private.bump_financial_version(p_session uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
begin
  update public.reconciliations set status = 'stale' where session_id = p_session and status = 'proposed';
  update public.sessions set financial_version = financial_version + 1,
         status = case when status = 'reconciliation' then 'closing' else status end
   where id = p_session;
end $$;

create or replace function app_private.notify_session_admins(p_session uuid, p_except uuid, p_type text, p_title text, p_msg text, p_dedupe text)
returns void language sql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select app_private.notify(a.user_id, p_type, p_title, p_msg, '/session/' || p_session || '/host', 'session', p_session,
                            case when p_dedupe is null then null else p_dedupe || ':' || a.user_id end)
    from public.session_administrators a
   where a.session_id = p_session and a.revoked_at is null and a.scope = 'full' and a.user_id is distinct from p_except;
$$;

-- ---------------------------------------------------------------- creation & publication
create or replace function public.create_session(p_type text, p_league uuid, p_name text, p_admission text, p_mode text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_verified_user(); v_id uuid; v_lock uuid;
begin
  if p_type not in ('league','standalone') or p_mode not in ('direct','banker') or p_admission not in ('auto','approval') then
    perform app_private.fail('Invalid session settings.'); end if;
  if p_type = 'league' then
    if not app_private.is_league_admin(p_league, u) then perform app_private.fail('Only league owners and moderators can create league sessions.'); end if;
    if (select status from public.leagues where id = p_league) <> 'active' then perform app_private.fail('This league is archived.'); end if;
  else
    p_league := null;
  end if;
  select session_id into v_lock from public.active_session_locks where user_id = u;
  if v_lock is not null then perform app_private.fail('You are already in an active game. Finish it before hosting another.'); end if;
  if char_length(trim(coalesce(p_name,''))) not between 1 and 60 then perform app_private.fail('Session name must be 1-60 characters.'); end if;
  insert into public.sessions(league_id, host_id, name, session_type, settlement_mode, admission_mode)
  values (p_league, u, trim(p_name), p_type, p_mode, p_admission) returning id into v_id;
  insert into public.session_administrators(session_id, user_id, scope, assigned_by) values (v_id, u, 'full', u);
  update public.profiles set last_session_settings = jsonb_build_object('type', p_type, 'league_id', p_league,
         'admission', p_admission, 'mode', p_mode) where id = u;
  return v_id;
end $$;

create or replace function public.update_draft_session(p_session uuid, p_name text, p_admission text, p_mode text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); s public.sessions;
begin
  select * into s from public.sessions where id = p_session for update;
  if s.host_id is distinct from u then perform app_private.fail('Session not found.'); end if;
  if s.status <> 'draft' then perform app_private.fail('Only drafts can be edited.'); end if;
  if p_mode not in ('direct','banker') or p_admission not in ('auto','approval') then perform app_private.fail('Invalid settings.'); end if;
  update public.sessions set name = trim(p_name), admission_mode = p_admission, settlement_mode = p_mode where id = p_session;
end $$;

create or replace function public.publish_session(p_session uuid, p_confirm_mode text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_verified_user(); s public.sessions;
begin
  select * into s from public.sessions where id = p_session for update;
  if s.host_id is distinct from u then perform app_private.fail('Session not found.'); end if;
  if s.status <> 'draft' then return jsonb_build_object('id', s.id, 'status', s.status, 'invite_token', s.invite_token); end if;
  if p_confirm_mode is distinct from s.settlement_mode then perform app_private.fail('Please confirm the settlement mode.'); end if;
  if s.league_id is not null and not app_private.is_league_admin(s.league_id, u) then perform app_private.fail('You are no longer a league administrator.'); end if;
  perform app_private.acquire_lock(u, s.id, 'host');
  update public.sessions set status = 'open', published_at = now(),
         invite_token = replace(gen_random_uuid()::text,'-','') || replace(gen_random_uuid()::text,'-',''),
         banker_id = case when settlement_mode = 'banker' then host_id else null end,
         scheduled_close_at = now() + interval '12 hours'
   where id = s.id returning * into s;
  perform app_private.audit(u, 'session', s.id, 'published', jsonb_build_object('mode', s.settlement_mode));
  return jsonb_build_object('id', s.id, 'status', s.status, 'invite_token', s.invite_token);
end $$;

-- ---------------------------------------------------------------- admission
create or replace function public.get_session_invite(p_token text) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); s public.sessions; v_my text;
begin
  select * into s from public.sessions where invite_token = p_token;
  if s.id is null then perform app_private.fail('This session link is not valid.'); end if;
  select status into v_my from public.session_participants where session_id = s.id and user_id = u;
  return jsonb_build_object('session_id', s.id, 'name', s.name, 'status', s.status, 'session_type', s.session_type,
    'settlement_mode', s.settlement_mode, 'admission_mode', s.admission_mode,
    'host', app_private.display_name(s.host_id),
    'league_name', (select name from public.leagues where id = s.league_id),
    'requires_membership', s.league_id is not null,
    'is_member', s.league_id is null or app_private.is_league_member(s.league_id, u),
    'my_status', case when v_my is not null and v_my <> 'left' then 'participant'
                      when exists (select 1 from public.session_join_requests where session_id = s.id and user_id = u and status = 'pending') then 'pending'
                      else 'none' end,
    'player_count', (select count(*) from public.session_participants where session_id = s.id and status <> 'left'));
end $$;

create or replace function app_private.admit_participant(p_session uuid, p_user uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare v_pid uuid;
begin
  perform app_private.acquire_lock(p_user, p_session, 'player');
  insert into public.session_participants(session_id, user_id) values (p_session, p_user)
  on conflict (session_id, user_id) do nothing returning id into v_pid;
  if v_pid is null then
    select id into v_pid from public.session_participants where session_id = p_session and user_id = p_user;
    update public.session_participants set status = 'joined' where id = v_pid and status = 'left';
    perform app_private.refresh_participant(v_pid);
  end if;
  return v_pid;
end $$;

-- Join via token (standalone or league) or via session id for league members.
create or replace function public.join_session(p_session uuid, p_token text) returns text
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_verified_user(); s public.sessions; v_part text; r uuid;
begin
  if p_token is not null then select * into s from public.sessions where invite_token = p_token for update;
  else select * into s from public.sessions where id = p_session for update; end if;
  if s.id is null or s.status = 'draft' then perform app_private.fail('Session not found.'); end if;
  if p_token is null and s.league_id is null and not app_private.is_session_verifier(s.id, u) then
    perform app_private.fail('Use the session invitation link to join.'); end if;
  if s.league_id is not null and not app_private.is_league_member(s.league_id, u) then
    perform app_private.fail('Only members of this league can join its sessions.'); end if;
  select status into v_part from public.session_participants where session_id = s.id and user_id = u;
  if v_part is not null and v_part <> 'left' then return 'participant'; end if;
  if s.status <> 'open' then perform app_private.fail('This session is no longer admitting players.'); end if;
  if s.admission_mode = 'auto' or app_private.is_session_admin(s.id, u) then
    perform app_private.admit_participant(s.id, u);
    if not app_private.is_session_admin(s.id, u) then
      perform app_private.notify_session_admins(s.id, u, 'session_joined', 'Player joined', app_private.display_name(u) || ' joined ' || s.name || '.', null);
    end if;
    return 'participant';
  end if;
  -- approval mode: must not be occupied elsewhere now (re-checked on approval)
  if exists (select 1 from public.active_session_locks where user_id = u and session_id <> s.id) then
    perform app_private.fail('You are already in another active game.'); end if;
  insert into public.session_join_requests(session_id, user_id) values (s.id, u) on conflict do nothing returning id into r;
  if r is not null then
    perform app_private.notify_session_admins(s.id, u, 'session_request', 'Join request',
      app_private.display_name(u) || ' asked to join ' || s.name || '.', 'sjr:' || r);
  end if;
  return 'pending';
end $$;

create or replace function public.resolve_session_request(p_request uuid, p_approve boolean) returns text
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); r public.session_join_requests; s public.sessions; v_note text;
begin
  select * into r from public.session_join_requests where id = p_request for update;
  if r.id is null or not app_private.is_session_admin(r.session_id, u) then perform app_private.fail('Request not found.'); end if;
  if r.status <> 'pending' then return r.status; end if;
  select * into s from public.sessions where id = r.session_id for update;
  if p_approve then
    if s.status <> 'open' then perform app_private.fail('Session is no longer admitting players.'); end if;
    if s.league_id is not null and not app_private.is_league_member(s.league_id, r.user_id) then
      p_approve := false; v_note := 'no_longer_member';
    elsif exists (select 1 from public.active_session_locks where user_id = r.user_id and session_id <> s.id) then
      p_approve := false; v_note := 'in_another_game';
    else
      perform app_private.admit_participant(s.id, r.user_id);
    end if;
  end if;
  update public.session_join_requests set status = case when p_approve then 'approved' else 'rejected' end,
         resolved_by = u, resolved_at = now(), resolution_note = v_note where id = r.id;
  perform app_private.notify(r.user_id, 'session_request_resolved',
     case when p_approve then 'You''re in: ' || s.name else 'Join request declined' end,
     case when p_approve then 'The host approved your request. Submit your buy-in when you get chips.'
          when v_note = 'in_another_game' then 'You could not be admitted because you are in another active game.'
          else 'Your request to join ' || s.name || ' was declined.' end,
     case when p_approve then '/session/' || s.id else '/play' end, 'session', s.id, 'sjr-res:' || r.id);
  if v_note is not null then perform app_private.fail(case v_note when 'in_another_game' then 'That player is in another active game; request declined.' else 'That player is no longer a league member; request declined.' end); end if;
  return case when p_approve then 'approved' else 'rejected' end;
end $$;

create or replace function public.set_session_admission(p_session uuid, p_mode text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  if not app_private.is_session_admin(p_session, u) then perform app_private.fail('Not permitted.'); end if;
  if p_mode not in ('auto','approval') then perform app_private.fail('Invalid admission mode.'); end if;
  update public.sessions set admission_mode = p_mode where id = p_session and status in ('draft','open');
  if not found then perform app_private.fail('Admission is closed for this session.'); end if;
end $$;

-- Leave a session before any financial activity (frees the active-game slot).
create or replace function public.leave_session(p_session uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); p public.session_participants;
begin
  select * into p from public.session_participants where session_id = p_session and user_id = u for update;
  if p.id is null then
    update public.session_join_requests set status = 'cancelled', resolved_at = now() where session_id = p_session and user_id = u and status = 'pending';
    return;
  end if;
  if p.status = 'completed' or p.status = 'left' then perform app_private.sync_lock(u, p_session); return; end if;
  if p.status <> 'joined' then perform app_private.fail('You have financial activity in this session; cash out instead.'); end if;
  update public.session_participants set status = 'left' where id = p.id;
  perform app_private.sync_lock(u, p_session);
end $$;

-- ---------------------------------------------------------------- session administration
create or replace function public.claim_session_admin(p_session uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_verified_user(); s public.sessions;
begin
  select * into s from public.sessions where id = p_session for update;
  if s.league_id is null or not app_private.is_league_admin(s.league_id, u) then
    perform app_private.fail('Only league owners and moderators can assist with this session.'); end if;
  if s.status not in ('open','closing','reconciliation') then perform app_private.fail('This session is not active.'); end if;
  if app_private.is_session_admin(s.id, u) then return; end if;
  perform app_private.acquire_lock(u, s.id, 'admin');
  update public.session_administrators set revoked_at = now() where session_id = s.id and user_id = u and revoked_at is null;
  insert into public.session_administrators(session_id, user_id, scope, assigned_by) values (s.id, u, 'full', u);
  perform app_private.audit(u, 'session', s.id, 'admin_claimed');
  perform app_private.notify(s.host_id, 'session_admin_added', 'Co-administrator added',
     app_private.display_name(u) || ' is now helping administer ' || s.name || '.', '/session/' || s.id || '/host', 'session', s.id, 'admin-claim:' || s.id || ':' || u);
end $$;

create or replace function public.add_session_verifier(p_session uuid, p_user uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  if not app_private.is_session_admin(p_session, u) then perform app_private.fail('Not permitted.'); end if;
  if not exists (select 1 from public.session_participants where session_id = p_session and user_id = p_user and status <> 'left') then
    perform app_private.fail('The verifier must be a player in this session.'); end if;
  if app_private.is_session_verifier(p_session, p_user) then return; end if;
  insert into public.session_administrators(session_id, user_id, scope, assigned_by) values (p_session, p_user, 'host_entry_verifier', u);
  perform app_private.audit(u, 'session', p_session, 'verifier_added', jsonb_build_object('user', p_user));
  perform app_private.notify(p_user, 'verifier_assigned', 'You can verify host entries',
     'You were asked to verify the host''s own buy-ins and cash-outs.', '/session/' || p_session || '/host', 'session', p_session, 'verifier:' || p_session || ':' || p_user);
end $$;

create or replace function public.revoke_session_admin(p_session uuid, p_user uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); s public.sessions;
begin
  select * into s from public.sessions where id = p_session;
  if s.host_id <> u or p_user = s.host_id then perform app_private.fail('Not permitted.'); end if;
  update public.session_administrators set revoked_at = now() where session_id = p_session and user_id = p_user and revoked_at is null;
  perform app_private.sync_lock(p_user, p_session);
end $$;

-- ---------------------------------------------------------------- closing / extension / cancellation
create or replace function app_private.close_session(p_session uuid, p_reason text, p_actor uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare s public.sessions; p record;
begin
  select * into s from public.sessions where id = p_session for update;
  if s.status <> 'open' then return; end if;
  update public.sessions set status = 'closing', closed_at = now(), close_reason = p_reason where id = p_session;
  update public.session_join_requests set status = 'cancelled', resolved_at = now(), resolution_note = 'session_closed'
   where session_id = p_session and status = 'pending';
  -- pending (unverified) initial buy-ins remain visible for the host to verify or reject
  for p in select * from public.session_participants where session_id = p_session loop
    if p.status = 'joined' then
      update public.session_participants set status = 'left' where id = p.id;
    end if;
    perform app_private.refresh_participant(p.id);
    if exists (select 1 from public.playing_intervals where session_participant_id = p.id and effective_ended_at is null) then
      perform app_private.notify(p.user_id, 'cash_out_required', 'Cash-out required',
         s.name || ' has ended. Submit the value of your chips.', '/session/' || p_session, 'session', p_session, 'close:' || p_session);
    end if;
  end loop;
  perform app_private.notify_session_admins(p_session, null, 'session_closing', 'Session closing',
     s.name || ' is closing (' || case p_reason when 'host_ended' then 'ended by host' when 'all_cashed_out' then 'everyone cashed out'
       when 'time_limit' then 'time limit reached' else p_reason end || '). Verify remaining cash-outs, then reconcile.', 'closing:' || p_session);
  perform app_private.audit(p_actor, 'session', p_session, 'closing', jsonb_build_object('reason', p_reason));
end $$;

create or replace function app_private.maybe_auto_close(p_session uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
begin
  if (select status from public.sessions where id = p_session) = 'open'
     and exists (select 1 from public.financial_entries where session_id = p_session and entry_type in ('buy_in','rebuy') and verification_status = 'verified')
     and not exists (select 1 from public.financial_entries where session_id = p_session and verification_status in ('pending','awaiting_player'))
     and not exists (select 1 from public.playing_intervals i join public.session_participants p on p.id = i.session_participant_id
                      where p.session_id = p_session and i.effective_ended_at is null) then
    perform app_private.close_session(p_session, 'all_cashed_out', null);
  end if;
end $$;

create or replace function public.end_session(p_session uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  if not app_private.is_session_admin(p_session, u) then perform app_private.fail('Not permitted.'); end if;
  if (select status from public.sessions where id = p_session) <> 'open' then perform app_private.fail('Session is not open.'); end if;
  perform app_private.close_session(p_session, 'host_ended', u);
end $$;

create or replace function public.extend_session(p_session uuid) returns timestamptz
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); s public.sessions;
begin
  if not app_private.is_session_admin(p_session, u) then perform app_private.fail('Not permitted.'); end if;
  select * into s from public.sessions where id = p_session for update;
  if s.status <> 'open' then perform app_private.fail('Only open sessions can be extended.'); end if;
  update public.sessions set scheduled_close_at = greatest(scheduled_close_at, now()) + interval '2 hours', close_warning_sent_at = null
   where id = p_session returning * into s;
  insert into public.session_extensions(session_id, extended_by, previous_close_at, new_close_at)
  values (p_session, u, s.scheduled_close_at - interval '2 hours', s.scheduled_close_at);
  return s.scheduled_close_at;
end $$;

create or replace function public.cancel_session(p_session uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); s public.sessions; p record;
begin
  select * into s from public.sessions where id = p_session for update;
  if s.id is null or s.host_id <> u then perform app_private.fail('Only the host can cancel a session.'); end if;
  if s.status not in ('draft','open','closing') then perform app_private.fail('This session can no longer be cancelled.'); end if;
  if exists (select 1 from public.financial_entries where session_id = p_session and verification_status = 'verified') then
    perform app_private.fail('Sessions with verified buy-ins or cash-outs cannot be cancelled. Finish and finalize instead.'); end if;
  if exists (select 1 from public.payment_obligations where session_id = p_session and status in ('marked_sent','confirmed_received','disputed')) then
    perform app_private.fail('A player has reported or confirmed an upfront payment. Resolve it before cancelling.'); end if;
  update public.financial_entries set verification_status = 'rejected', rejection_reason = 'Session cancelled', version = version + 1
   where session_id = p_session and verification_status in ('pending','awaiting_player');
  update public.payment_obligations set status = 'cancelled', cancelled_at = now() where session_id = p_session and status = 'outstanding';
  update public.session_join_requests set status = 'cancelled', resolved_at = now() where session_id = p_session and status = 'pending';
  for p in select * from public.session_participants where session_id = p_session loop
    update public.session_participants set status = 'left' where id = p.id;
    perform app_private.notify(p.user_id, 'session_cancelled', 'Session cancelled', s.name || ' was cancelled by the host.', '/play', 'session', p_session, 'cancel:' || p_session);
  end loop;
  update public.sessions set status = 'cancelled', cancelled_at = now() where id = p_session;
  delete from public.active_session_locks where session_id = p_session;
  perform app_private.audit(u, 'session', p_session, 'cancelled');
end $$;

-- Server-side scheduler: deadline warnings, automatic closing, overdue payment notices.
create or replace function public.process_due_sessions() returns integer
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare s record; n integer := 0; o record;
begin
  for s in select id, name from public.sessions where status = 'open' and scheduled_close_at <= now() + interval '5 minutes'
            and close_warning_sent_at is null for update skip locked loop
    update public.sessions set close_warning_sent_at = now() where id = s.id;
    perform app_private.notify_session_admins(s.id, null, 'session_deadline', 'Session closes in 5 minutes',
       s.name || ' reaches its time limit soon. Extend it if the game is still running.', 'deadline:' || s.id || ':' || extract(epoch from now())::bigint / 3600);
  end loop;
  for s in select id from public.sessions where status = 'open' and scheduled_close_at <= now() for update skip locked loop
    perform app_private.close_session(s.id, 'time_limit', null); n := n + 1;
  end loop;
  for o in select * from public.payment_obligations where status in ('outstanding','marked_sent','disputed') and due_at < now()
            and payment_category <> 'banker_upfront_buy_in' loop
    perform app_private.notify(o.sender_id, 'payment_overdue', 'Payment overdue',
      'A payment of ' || app_private.fmt(o.amount_cents) || ' to ' || app_private.display_name(o.recipient_id) || ' is past due.',
      '/payments/' || o.id, 'payment', o.id, 'overdue:' || o.id);
  end loop;
  return n;
end $$;

-- ---------------------------------------------------------------- financial entries
create or replace function app_private.notify_verifiers(p_session uuid, p_owner uuid, p_entry uuid, p_title text, p_msg text) returns integer
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare a record; n integer := 0;
begin
  for a in select distinct user_id from public.session_administrators
            where session_id = p_session and revoked_at is null and app_private.can_verify(p_session, user_id, p_owner) loop
    perform app_private.notify(a.user_id, 'verification_needed', p_title, p_msg, '/session/' || p_session || '/host', 'financial_entry', p_entry, 'verify:' || p_entry);
    n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.submit_entry(p_session uuid, p_kind text, p_amount_cents bigint, p_idempotency_key uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); s public.sessions; p public.session_participants; e public.financial_entries;
        v_iv uuid; v_type text; v_verified_in bigint; v_out bigint; v_verifiers integer;
begin
  if p_idempotency_key is null then perform app_private.fail('Missing request key.'); end if;
  select * into e from public.financial_entries where session_id = p_session and submitted_by = u and idempotency_key = p_idempotency_key;
  if e.id is not null then return jsonb_build_object('entry_id', e.id, 'status', e.verification_status, 'duplicate', true); end if;

  select * into s from public.sessions where id = p_session for update;
  select * into p from public.session_participants where session_id = p_session and user_id = u for update;
  if s.id is null or p.id is null or p.status = 'left' then perform app_private.fail('Join the session first.'); end if;
  select id into v_iv from public.playing_intervals where session_participant_id = p.id and effective_ended_at is null;

  if p_kind = 'buy_in' then
    perform app_private.check_amount(p_amount_cents, false);
    if s.status <> 'open' then perform app_private.fail('New buy-ins are closed for this session.'); end if;
    if exists (select 1 from public.financial_entries where session_participant_id = p.id and entry_type = 'cash_out'
                and verification_status in ('pending','awaiting_player')) then
      perform app_private.fail('Your cash-out is awaiting verification.'); end if;
    perform app_private.acquire_lock(u, s.id, 'player');  -- rejoining after cash-out re-checks occupancy
    v_type := case when v_iv is null then 'buy_in' else 'rebuy' end;
  elsif p_kind = 'cash_out' then
    perform app_private.check_amount(p_amount_cents, true);
    if s.status not in ('open','closing') then perform app_private.fail('Cash-outs are closed for this session.'); end if;
    if v_iv is null then perform app_private.fail('You have no verified buy-in to cash out.'); end if;
    if exists (select 1 from public.financial_entries where session_participant_id = p.id and verification_status in ('pending','awaiting_player')) then
      perform app_private.fail('Resolve your pending submission before cashing out.'); end if;
    select coalesce(sum(effective_amount_cents) filter (where entry_type <> 'cash_out'), 0),
           coalesce(sum(effective_amount_cents) filter (where entry_type = 'cash_out'), 0)
      into v_verified_in, v_out
      from public.financial_entries where session_participant_id = p.id and verification_status = 'verified';
    if v_out + p_amount_cents > 1000 * v_verified_in then
      perform app_private.fail('Cash-out exceeds 1,000x your verified buy-ins. Check the amount.'); end if;
    v_type := 'cash_out';
  else
    perform app_private.fail('Unknown entry type.');
  end if;

  insert into public.financial_entries(session_id, session_participant_id, playing_interval_id, entry_type,
     original_amount_cents, effective_amount_cents, submitted_by, idempotency_key)
  values (s.id, p.id, case when v_type = 'cash_out' then v_iv end, v_type, p_amount_cents, p_amount_cents, u, p_idempotency_key)
  returning * into e;

  if s.settlement_mode = 'banker' and v_type <> 'cash_out' and u <> s.banker_id then
    insert into public.payment_obligations(session_id, league_id, financial_entry_id, sender_id, recipient_id, amount_cents,
       payment_category, due_at, generation_key)
    values (s.id, s.league_id, e.id, u, s.banker_id, p_amount_cents, 'banker_upfront_buy_in', now() + interval '24 hours', 'upfront:' || e.id);
    perform app_private.notify(s.banker_id, 'payment_new', 'Upfront buy-in payment',
       app_private.display_name(u) || ' owes you ' || app_private.fmt(p_amount_cents) || ' for a buy-in. Confirm when you receive it.',
       '/payments', 'financial_entry', e.id, 'upfront:' || e.id);
  end if;

  v_verifiers := app_private.notify_verifiers(s.id, u, e.id,
     case when v_type = 'cash_out' then 'Cash-out to verify' else 'Buy-in to verify' end,
     app_private.display_name(u) || ' submitted a ' || replace(v_type, '_', '-') || ' of ' || app_private.fmt(p_amount_cents) || '.');
  perform app_private.refresh_participant(p.id);
  return jsonb_build_object('entry_id', e.id, 'status', e.verification_status, 'entry_type', v_type,
                            'needs_independent_verifier', v_verifiers = 0);
end $$;

create or replace function app_private.cancel_upfront(p_entry uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare o public.payment_obligations;
begin
  select * into o from public.payment_obligations where financial_entry_id = p_entry and payment_category = 'banker_upfront_buy_in' for update;
  if o.id is null then return; end if;
  if o.status in ('marked_sent','confirmed_received') then
    perform app_private.fail('This buy-in has a reported or confirmed upfront payment. The banker must confirm or dispute receipt first.');
  end if;
  update public.payment_obligations set status = 'cancelled', cancelled_at = now() where id = o.id;
  insert into public.payment_events(payment_obligation_id, event_type, from_status, to_status) values (o.id, 'cancelled', o.status, 'cancelled');
end $$;

create or replace function public.withdraw_entry(p_entry uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); e public.financial_entries;
begin
  select * into e from public.financial_entries where id = p_entry for update;
  if e.id is null or e.submitted_by <> u or e.on_behalf then perform app_private.fail('Entry not found.'); end if;
  if e.verification_status <> 'pending' then perform app_private.fail('Only pending submissions can be withdrawn.'); end if;
  perform app_private.cancel_upfront(e.id);
  update public.financial_entries set verification_status = 'withdrawn', version = version + 1 where id = e.id;
  perform app_private.bump_financial_version(e.session_id);
  perform app_private.refresh_participant(e.session_participant_id);
end $$;

-- Apply verification (shared by admin approval and player-confirmed on-behalf cash-outs).
create or replace function app_private.apply_verified(p_entry uuid, p_verifier uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare e public.financial_entries; s public.sessions; v_iv uuid; v_eff timestamptz;
begin
  select * into e from public.financial_entries where id = p_entry for update;
  select * into s from public.sessions where id = e.session_id for update;
  if e.entry_type = 'cash_out' then
    v_eff := least(e.submitted_at, coalesce(s.closed_at, e.submitted_at));
    select greatest(v_eff, effective_started_at) into v_eff from public.playing_intervals where id = e.playing_interval_id;
    update public.playing_intervals set effective_ended_at = v_eff, ended_by_entry = e.id
     where id = e.playing_interval_id and effective_ended_at is null;
    if not found then perform app_private.fail('This cash-out no longer matches an open playing period.'); end if;
    update public.sessions set playing_ended_at = greatest(coalesce(playing_ended_at, v_eff), v_eff) where id = s.id;
  else
    v_eff := e.submitted_at;
    select id into v_iv from public.playing_intervals where session_participant_id = e.session_participant_id and effective_ended_at is null;
    if v_iv is null then
      insert into public.playing_intervals(session_participant_id, effective_started_at, started_by_entry)
      values (e.session_participant_id, v_eff, e.id) returning id into v_iv;
    end if;
    update public.financial_entries set playing_interval_id = v_iv where id = e.id;
    if s.started_at is null and s.status = 'open' then
      -- the 12-hour playing clock starts at the first effective verified buy-in
      update public.sessions set scheduled_close_at = greatest(v_eff + interval '12 hours', now() + interval '10 minutes') where id = s.id;
    end if;
    update public.sessions set started_at = least(coalesce(started_at, v_eff), v_eff) where id = s.id;
  end if;
  update public.financial_entries set verification_status = 'verified', verified_by = p_verifier, verified_at = now(),
         effective_at = v_eff, version = version + 1 where id = e.id;
  perform app_private.bump_financial_version(s.id);
  perform app_private.refresh_participant(e.session_participant_id);
end $$;

create or replace function public.verify_entry(p_entry uuid, p_expected_version integer, p_approve boolean, p_reason text) returns text
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); e public.financial_entries; s public.sessions; v_owner uuid; o public.payment_obligations;
begin
  select * into e from public.financial_entries where id = p_entry for update;
  if e.id is null then perform app_private.fail('Entry not found.'); end if;
  select user_id into v_owner from public.session_participants where id = e.session_participant_id;
  if not app_private.can_verify(e.session_id, u, v_owner) then
    perform app_private.fail(case when u = v_owner then 'You cannot verify your own entry. Another administrator or a designated verifier must.' else 'Not permitted.' end);
  end if;
  if e.verification_status <> 'pending' then perform app_private.fail('This submission was already resolved.'); end if;
  if e.version <> p_expected_version then perform app_private.fail('This submission changed. Refresh and review it again.'); end if;
  select * into s from public.sessions where id = e.session_id;
  if s.status not in ('open','closing') then perform app_private.fail('Session is not accepting verifications.'); end if;
  if p_approve then
    if s.settlement_mode = 'banker' and e.entry_type <> 'cash_out' and v_owner <> s.banker_id then
      select * into o from public.payment_obligations where financial_entry_id = e.id and payment_category = 'banker_upfront_buy_in';
      if o.status is distinct from 'confirmed_received' then
        perform app_private.fail('The banker must confirm receipt of the upfront payment before this buy-in can be verified.'); end if;
    end if;
    perform app_private.apply_verified(e.id, u);
    perform app_private.notify(v_owner, 'entry_verified',
       initcap(app_private.entry_label(e.entry_type)) || ' verified',
       'Your ' || replace(e.entry_type, '_', '-') || ' of ' || app_private.fmt(e.effective_amount_cents) || ' was verified.',
       '/session/' || e.session_id, 'financial_entry', e.id, 'verified:' || e.id);
    if e.entry_type = 'cash_out' then perform app_private.maybe_auto_close(e.session_id); end if;
    return 'verified';
  end if;
  if char_length(trim(coalesce(p_reason,''))) < 3 then perform app_private.fail('Give a reason so the player can correct it.'); end if;
  if e.entry_type <> 'cash_out' then perform app_private.cancel_upfront(e.id); end if;
  update public.financial_entries set verification_status = 'rejected', rejection_reason = trim(p_reason),
         verified_by = u, verified_at = now(), version = version + 1 where id = e.id;
  perform app_private.bump_financial_version(e.session_id);
  perform app_private.refresh_participant(e.session_participant_id);
  perform app_private.notify(v_owner, 'entry_rejected', initcap(app_private.entry_label(e.entry_type)) || ' rejected',
     'Your ' || replace(e.entry_type, '_', '-') || ' of ' || app_private.fmt(e.effective_amount_cents) || ' was rejected: ' || trim(p_reason),
     '/session/' || e.session_id, 'financial_entry', e.id, 'rejected:' || e.id);
  return 'rejected';
end $$;

-- Missing cash-out: an admin proposes an amount; the player must confirm it (two-party).
create or replace function public.propose_cash_out_for_player(p_participant uuid, p_amount_cents bigint, p_idempotency_key uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); p public.session_participants; s public.sessions; v_iv uuid; e public.financial_entries; v_in bigint; v_out bigint;
begin
  select * into p from public.session_participants where id = p_participant for update;
  if p.id is null or not app_private.is_session_admin(p.session_id, u) or p.user_id = u then perform app_private.fail('Not permitted.'); end if;
  select * into e from public.financial_entries where session_id = p.session_id and submitted_by = u and idempotency_key = p_idempotency_key;
  if e.id is not null then return e.id; end if;
  select * into s from public.sessions where id = p.session_id;
  if s.status not in ('open','closing') then perform app_private.fail('Session is not accepting cash-outs.'); end if;
  perform app_private.check_amount(p_amount_cents, true);
  select id into v_iv from public.playing_intervals where session_participant_id = p.id and effective_ended_at is null;
  if v_iv is null then perform app_private.fail('This player has no open playing period.'); end if;
  if exists (select 1 from public.financial_entries where session_participant_id = p.id and verification_status in ('pending','awaiting_player')) then
    perform app_private.fail('This player already has a pending submission.'); end if;
  select coalesce(sum(effective_amount_cents) filter (where entry_type <> 'cash_out'), 0), coalesce(sum(effective_amount_cents) filter (where entry_type = 'cash_out'), 0)
    into v_in, v_out from public.financial_entries where session_participant_id = p.id and verification_status = 'verified';
  if v_out + p_amount_cents > 1000 * v_in then perform app_private.fail('Cash-out exceeds 1,000x verified buy-ins.'); end if;
  insert into public.financial_entries(session_id, session_participant_id, playing_interval_id, entry_type, original_amount_cents,
     effective_amount_cents, verification_status, submitted_by, on_behalf, idempotency_key)
  values (p.session_id, p.id, v_iv, 'cash_out', p_amount_cents, p_amount_cents, 'awaiting_player', u, true, p_idempotency_key)
  returning * into e;
  perform app_private.refresh_participant(p.id);
  perform app_private.notify(p.user_id, 'cash_out_proposed', 'Confirm your cash-out',
     app_private.display_name(u) || ' recorded your cash-out as ' || app_private.fmt(p_amount_cents) || '. Confirm or reject it.',
     '/session/' || p.session_id, 'financial_entry', e.id, 'onbehalf:' || e.id);
  return e.id;
end $$;

create or replace function public.respond_proposed_cash_out(p_entry uuid, p_accept boolean) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); e public.financial_entries; v_owner uuid;
begin
  select * into e from public.financial_entries where id = p_entry for update;
  select user_id into v_owner from public.session_participants where id = e.session_participant_id;
  if e.id is null or v_owner <> u or e.verification_status <> 'awaiting_player' then perform app_private.fail('Nothing to confirm.'); end if;
  if (select status from public.sessions where id = e.session_id) not in ('open','closing') then perform app_private.fail('Session is not accepting cash-outs.'); end if;
  if p_accept then
    update public.financial_entries set player_confirmed_at = now() where id = e.id;
    perform app_private.apply_verified(e.id, e.submitted_by);
    perform app_private.maybe_auto_close(e.session_id);
  else
    update public.financial_entries set verification_status = 'rejected', rejection_reason = 'Player did not confirm this amount', version = version + 1 where id = e.id;
    perform app_private.bump_financial_version(e.session_id);
    perform app_private.refresh_participant(e.session_participant_id);
  end if;
  perform app_private.notify(e.submitted_by, 'cash_out_proposal_resolved',
     case when p_accept then 'Cash-out confirmed' else 'Cash-out proposal rejected' end,
     app_private.display_name(u) || case when p_accept then ' confirmed ' else ' rejected ' end || app_private.fmt(e.effective_amount_cents) || '.',
     '/session/' || e.session_id || '/host', 'financial_entry', e.id, 'onbehalf-res:' || e.id);
end $$;

-- ---------------------------------------------------------------- corrections of verified entries
create or replace function public.propose_correction(p_entry uuid, p_expected_version integer, p_amount_cents bigint, p_reason text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); e public.financial_entries; v_owner uuid; v_id uuid; v_status text;
begin
  select * into e from public.financial_entries where id = p_entry for update;
  if e.id is null or not app_private.is_session_admin(e.session_id, u) then perform app_private.fail('Not permitted.'); end if;
  select user_id into v_owner from public.session_participants where id = e.session_participant_id;
  if v_owner = u then perform app_private.fail('Another administrator must propose corrections to your own entries.'); end if;
  select status into v_status from public.sessions where id = e.session_id;
  if v_status not in ('open','closing','reconciliation') then perform app_private.fail('Financial records are locked.'); end if;
  if e.verification_status <> 'verified' then perform app_private.fail('Only verified entries are corrected this way.'); end if;
  if e.version <> p_expected_version then perform app_private.fail('This entry changed. Refresh and review it again.'); end if;
  perform app_private.check_amount(p_amount_cents, e.entry_type = 'cash_out');
  if p_amount_cents = e.effective_amount_cents then perform app_private.fail('The proposed amount is unchanged.'); end if;
  if char_length(trim(coalesce(p_reason,''))) < 3 then perform app_private.fail('A correction reason is required.'); end if;
  if exists (select 1 from public.financial_corrections where financial_entry_id = e.id and status = 'rejected'
              and proposed_amount_cents = p_amount_cents and resolved_at > now() - interval '10 minutes') then
    perform app_private.fail('The player just rejected this exact correction.'); end if;
  insert into public.financial_corrections(financial_entry_id, session_id, entry_version, proposed_by, affected_user_id,
     original_effective_amount_cents, proposed_amount_cents, reason)
  values (e.id, e.session_id, e.version, u, v_owner, e.effective_amount_cents, p_amount_cents, trim(p_reason)) returning id into v_id;
  perform app_private.notify(v_owner, 'correction_proposed', 'Correction needs your review',
     'Your ' || replace(e.entry_type,'_','-') || ' of ' || app_private.fmt(e.effective_amount_cents) || ' would become '
       || app_private.fmt(p_amount_cents) || ': ' || trim(p_reason), '/session/' || e.session_id, 'financial_correction', v_id, 'corr:' || v_id);
  return v_id;
end $$;

create or replace function public.resolve_correction(p_correction uuid, p_approve boolean) returns text
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); c public.financial_corrections; e public.financial_entries; s public.sessions; v_diff bigint;
begin
  select * into c from public.financial_corrections where id = p_correction for update;
  if c.id is null or c.affected_user_id <> u then perform app_private.fail('Correction not found.'); end if;
  if c.status <> 'pending' then return c.status; end if;
  select * into e from public.financial_entries where id = c.financial_entry_id for update;
  select * into s from public.sessions where id = c.session_id for update;
  if s.status not in ('open','closing','reconciliation') then perform app_private.fail('Financial records are locked.'); end if;
  if e.version <> c.entry_version or e.effective_amount_cents <> c.original_effective_amount_cents then
    update public.financial_corrections set status = 'stale', resolved_at = now(), resolved_by = u where id = c.id;
    return 'stale';
  end if;
  update public.financial_corrections set status = case when p_approve then 'approved' else 'rejected' end,
         resolved_at = now(), resolved_by = u where id = c.id;
  if p_approve then
    update public.financial_entries set effective_amount_cents = c.proposed_amount_cents, version = version + 1 where id = e.id;
    v_diff := c.proposed_amount_cents - c.original_effective_amount_cents;
    if s.settlement_mode = 'banker' and e.entry_type <> 'cash_out' and u <> s.banker_id then
      insert into public.payment_obligations(session_id, league_id, financial_entry_id, sender_id, recipient_id, amount_cents, payment_category, due_at, generation_key)
      values (s.id, s.league_id, e.id,
              case when v_diff > 0 then u else s.banker_id end, case when v_diff > 0 then s.banker_id else u end,
              abs(v_diff), case when v_diff > 0 then 'banker_funding_correction' else 'banker_refund' end,
              now() + interval '24 hours', 'correction:' || c.id);
    end if;
    perform app_private.bump_financial_version(s.id);
    perform app_private.audit(u, 'financial_entry', e.id, 'correction_applied',
       jsonb_build_object('from', c.original_effective_amount_cents, 'to', c.proposed_amount_cents, 'correction', c.id));
  end if;
  perform app_private.refresh_participant(e.session_participant_id);
  perform app_private.notify(c.proposed_by, 'correction_resolved', case when p_approve then 'Correction approved' else 'Correction rejected' end,
     app_private.display_name(u) || case when p_approve then ' approved ' else ' rejected ' end || 'the correction to ' || app_private.fmt(c.proposed_amount_cents) || '.',
     '/session/' || s.id || '/host', 'financial_correction', c.id, 'corr-res:' || c.id);
  return case when p_approve then 'approved' else 'rejected' end;
end $$;

create or replace function public.withdraw_correction(p_correction uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  update public.financial_corrections set status = 'withdrawn', resolved_at = now(), resolved_by = u
   where id = p_correction and proposed_by = u and status = 'pending';
  if not found then perform app_private.fail('Correction not found.'); end if;
end $$;
