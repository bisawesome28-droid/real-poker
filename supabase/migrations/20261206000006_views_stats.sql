-- Real Poker: read models (home, active session, session view), personal & league statistics with privacy.

-- ---------------------------------------------------------------- active session banner
create or replace function public.get_my_active_session() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); l public.active_session_locks; s public.sessions; p public.session_participants;
        v_admin boolean; v_state text; v_pending integer;
begin
  select * into l from public.active_session_locks where user_id = u;
  if l.user_id is null then return null; end if;
  select * into s from public.sessions where id = l.session_id;
  select * into p from public.session_participants where session_id = s.id and user_id = u;
  v_admin := app_private.is_session_admin(s.id, u);
  v_state := case
    when exists (select 1 from public.financial_corrections where session_id = s.id and affected_user_id = u and status = 'pending')
      or exists (select 1 from public.financial_entries e where e.session_participant_id = p.id and e.verification_status = 'awaiting_player') then 'correction_required'
    when p.status = 'cashout_rejected' then 'cashout_rejected'
    when p.status = 'cashout_required' then 'cashout_required'
    when p.status = 'cashout_pending' or p.status = 'buyin_pending' then 'awaiting_verification'
    when p.status = 'playing' then 'playing'
    when v_admin and s.status in ('closing','reconciliation') then 'host_finalization_required'
    when v_admin then 'host_managing'
    else 'joined' end;
  select count(*) into v_pending from public.financial_entries e join public.session_participants pp on pp.id = e.session_participant_id
   where e.session_id = s.id and e.verification_status = 'pending' and app_private.can_verify(s.id, u, pp.user_id);
  return jsonb_build_object('session_id', s.id, 'name', s.name, 'status', s.status, 'state', v_state, 'is_admin', v_admin,
    'league_name', (select name from public.leagues where id = s.league_id),
    'league_color', (select accent_color from public.leagues where id = s.league_id),
    'my_verified_buy_ins_cents', coalesce((select sum(effective_amount_cents) from public.financial_entries
        where session_participant_id = p.id and entry_type <> 'cash_out' and verification_status = 'verified'), 0),
    'my_playing_since', (select effective_started_at from public.playing_intervals where session_participant_id = p.id and effective_ended_at is null),
    'my_played_seconds', coalesce((select sum(extract(epoch from (coalesce(effective_ended_at, now()) - effective_started_at)))::integer
        from public.playing_intervals where session_participant_id = p.id), 0),
    'pending_verifications', v_pending,
    'scheduled_close_at', s.scheduled_close_at);
end $$;

-- ---------------------------------------------------------------- home
create or replace function public.get_home() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); v_actions jsonb;
begin
  select coalesce(jsonb_agg(a order by (a->>'priority')::integer, a->>'at' desc), '[]') into v_actions from (
    select jsonb_build_object('kind', 'correction', 'priority', 1, 'at', c.created_at, 'title', 'Review a financial correction',
           'detail', app_private.fmt(c.original_effective_amount_cents) || ' → ' || app_private.fmt(c.proposed_amount_cents) || ' in ' || s.name,
           'route', '/session/' || s.id) a
      from public.financial_corrections c join public.sessions s on s.id = c.session_id
     where c.affected_user_id = u and c.status = 'pending'
    union all
    select jsonb_build_object('kind', 'confirm_payment', 'priority', 2, 'at', o.last_marked_sent_at, 'title', 'Confirm a payment',
           'detail', app_private.display_name(o.sender_id) || ' marked ' || app_private.fmt(o.amount_cents) || ' as sent', 'route', '/payments/' || o.id)
      from public.payment_obligations o where o.recipient_id = u and o.status = 'marked_sent'
    union all
    select jsonb_build_object('kind', 'pay', 'priority', 3, 'at', o.created_at, 'title', 'Payment due',
           'detail', 'Pay ' || app_private.display_name(o.recipient_id) || ' ' || app_private.fmt(o.amount_cents)
                     || case when o.status = 'disputed' then ' (disputed)' else '' end, 'route', '/payments/' || o.id)
      from public.payment_obligations o where o.sender_id = u and o.status in ('outstanding','disputed')
    union all
    select jsonb_build_object('kind', 'ownership', 'priority', 4, 'at', t.created_at, 'title', 'League ownership offered',
           'detail', l.name, 'route', '/leagues/' || l.id || '/settings')
      from public.league_ownership_transfers t join public.leagues l on l.id = t.league_id where t.to_user = u and t.status = 'pending'
    union all
    select jsonb_build_object('kind', 'league_requests', 'priority', 5, 'at', max(r.created_at), 'title', count(*) || ' membership request(s)',
           'detail', l.name, 'route', '/leagues/' || l.id || '/members')
      from public.league_join_requests r join public.leagues l on l.id = r.league_id
     where r.status = 'pending' and app_private.is_league_admin(l.id, u) group by l.id, l.name
    union all
    select jsonb_build_object('kind', 'review', 'priority', 6, 'at', a.created_at, 'title', 'Reliability appeal to review', 'detail', 'Independent review assigned to you', 'route', '/payments/reviews')
      from public.reliability_appeals a where a.reviewer_id = u and a.status = 'under_review'
  ) x;
  return jsonb_build_object(
    'profile', (select jsonb_build_object('id', id, 'username', username, 'display_name', display_name, 'last_session_settings', last_session_settings,
                 'email_verified', exists (select 1 from auth.users au where au.id = u and au.email_confirmed_at is not null))
                from public.profiles where id = u),
    'active_session', public.get_my_active_session(),
    'actions', v_actions,
    'payments', (select jsonb_build_object(
        'owe_cents', coalesce(sum(amount_cents) filter (where sender_id = u), 0),
        'owe_count', count(*) filter (where sender_id = u),
        'owe_pending_confirmation_cents', coalesce(sum(amount_cents) filter (where sender_id = u and status = 'marked_sent'), 0),
        'owe_disputed_cents', coalesce(sum(amount_cents) filter (where sender_id = u and status = 'disputed'), 0),
        'owed_cents', coalesce(sum(amount_cents) filter (where recipient_id = u), 0),
        'owed_count', count(*) filter (where recipient_id = u),
        'owed_pending_confirmation_cents', coalesce(sum(amount_cents) filter (where recipient_id = u and status = 'marked_sent'), 0),
        'owed_disputed_cents', coalesce(sum(amount_cents) filter (where recipient_id = u and status = 'disputed'), 0))
       from public.payment_obligations where (sender_id = u or recipient_id = u) and status in ('outstanding','marked_sent','disputed')),
    'leagues', public.list_my_leagues(),
    'unread_notifications', (select count(*) from public.notifications where recipient_id = u and read_at is null and dismissed_at is null));
end $$;

create or replace function public.list_my_leagues() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'accent_color', l.accent_color, 'status', l.status,
      'role', m.role, 'my_sharing', m.financial_sharing_enabled,
      'member_count', (select count(*) from public.league_memberships x where x.league_id = l.id and x.membership_status = 'active'),
      'my_pnl_cents', (select sum(net_result_cents) from public.finalized_player_results f where f.league_id = l.id and f.user_id = u),
      'active_sessions', (select count(*) from public.sessions s where s.league_id = l.id and s.status in ('open','closing','reconciliation')))
      order by l.status, l.name), '[]')
    from public.league_memberships m join public.leagues l on l.id = m.league_id
   where m.user_id = u and m.membership_status = 'active');
end $$;

-- ---------------------------------------------------------------- session view (authorization-shaped)
create or replace function public.get_session_view(p_session uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); s public.sessions; p public.session_participants; v_admin boolean; v_verifier boolean;
        v_res jsonb; v_recon uuid;
begin
  select * into s from public.sessions where id = p_session;
  if s.id is null then perform app_private.fail('Session not found.'); end if;
  select * into p from public.session_participants where session_id = s.id and user_id = u;
  v_admin := app_private.is_session_admin(s.id, u);
  v_verifier := app_private.is_session_verifier(s.id, u);
  if not (v_admin or v_verifier or p.id is not null or (s.status <> 'draft' and s.league_id is not null and app_private.is_league_member(s.league_id, u))) then
    perform app_private.fail('Session not found.');
  end if;
  v_res := jsonb_build_object(
    'session', jsonb_build_object('id', s.id, 'name', s.name, 'status', s.status, 'session_type', s.session_type,
       'settlement_mode', s.settlement_mode, 'admission_mode', s.admission_mode, 'league_id', s.league_id,
       'league_name', (select name from public.leagues where id = s.league_id),
       'league_color', (select accent_color from public.leagues where id = s.league_id),
       'host_id', s.host_id, 'host_name', app_private.display_name(s.host_id), 'banker_id', s.banker_id,
       'invite_token', case when (v_admin or p.id is not null) and s.status = 'open' then s.invite_token end,
       'published_at', s.published_at, 'started_at', s.started_at, 'scheduled_close_at', s.scheduled_close_at,
       'closed_at', s.closed_at, 'close_reason', s.close_reason, 'finalized_at', s.finalized_at, 'playing_ended_at', s.playing_ended_at),
    'role', jsonb_build_object('is_admin', v_admin, 'is_verifier', v_verifier and not v_admin, 'is_host', s.host_id = u,
       'is_participant', p.id is not null and p.status <> 'left',
       'can_claim_admin', s.league_id is not null and not v_admin and s.status in ('open','closing','reconciliation') and app_private.is_league_admin(s.league_id, u),
       'pending_request', exists (select 1 from public.session_join_requests where session_id = s.id and user_id = u and status = 'pending')),
    'players', (select coalesce(jsonb_agg(jsonb_build_object('user_id', pp.user_id, 'participant_id', pp.id, 'display_name', app_private.display_name(pp.user_id),
                   'done', pp.status = 'completed') order by pp.joined_at), '[]')
                from public.session_participants pp where pp.session_id = s.id and pp.status <> 'left'),
    'me', case when p.id is null then null else jsonb_build_object('participant_id', p.id, 'status', p.status,
       'verified_buy_ins_cents', coalesce((select sum(effective_amount_cents) from public.financial_entries where session_participant_id = p.id and entry_type <> 'cash_out' and verification_status = 'verified'), 0),
       'verified_cash_outs_cents', coalesce((select sum(effective_amount_cents) from public.financial_entries where session_participant_id = p.id and entry_type = 'cash_out' and verification_status = 'verified'), 0),
       'playing_since', (select effective_started_at from public.playing_intervals where session_participant_id = p.id and effective_ended_at is null),
       'played_seconds', coalesce((select sum(extract(epoch from (coalesce(effective_ended_at, now()) - effective_started_at)))::integer from public.playing_intervals where session_participant_id = p.id), 0),
       'entries', (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'type', e.entry_type, 'amount_cents', e.effective_amount_cents,
                     'original_amount_cents', e.original_amount_cents, 'status', e.verification_status, 'submitted_at', e.submitted_at,
                     'rejection_reason', e.rejection_reason, 'on_behalf', e.on_behalf, 'version', e.version,
                     'upfront_payment', (select jsonb_build_object('id', o.id, 'status', o.status) from public.payment_obligations o
                        where o.financial_entry_id = e.id and o.payment_category = 'banker_upfront_buy_in')) order by e.submitted_at desc), '[]')
                   from public.financial_entries e where e.session_participant_id = p.id),
       'corrections', (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'entry_type', fe.entry_type, 'from_cents', c.original_effective_amount_cents,
                     'to_cents', c.proposed_amount_cents, 'reason', c.reason, 'status', c.status, 'proposed_by', app_private.display_name(c.proposed_by)) order by c.created_at desc), '[]')
                   from public.financial_corrections c join public.financial_entries fe on fe.id = c.financial_entry_id
                  where c.affected_user_id = u and c.session_id = s.id),
       'result', (select to_jsonb(f) - 'id' from public.finalized_player_results f where f.session_participant_id = p.id),
       'obligations', (select coalesce(jsonb_agg(app_private.payment_json(o, u) order by o.created_at), '[]')
                   from public.payment_obligations o where o.session_id = s.id and (o.sender_id = u or o.recipient_id = u) and o.status <> 'cancelled'))
     end);

  if v_admin then
    select id into v_recon from public.reconciliations where session_id = s.id and status in ('proposed','accepted') order by created_at desc limit 1;
    v_res := v_res || jsonb_build_object('admin', jsonb_build_object(
      'participants', (select coalesce(jsonb_agg(jsonb_build_object('participant_id', pp.id, 'user_id', pp.user_id,
           'display_name', app_private.display_name(pp.user_id), 'status', pp.status,
           'verified_buy_ins_cents', coalesce((select sum(effective_amount_cents) from public.financial_entries where session_participant_id = pp.id and entry_type <> 'cash_out' and verification_status = 'verified'), 0),
           'pending_buy_ins_cents', coalesce((select sum(effective_amount_cents) from public.financial_entries where session_participant_id = pp.id and entry_type <> 'cash_out' and verification_status = 'pending'), 0),
           'verified_cash_outs_cents', coalesce((select sum(effective_amount_cents) from public.financial_entries where session_participant_id = pp.id and entry_type = 'cash_out' and verification_status = 'verified'), 0),
           'played_seconds', coalesce((select sum(extract(epoch from (coalesce(i.effective_ended_at, now()) - i.effective_started_at)))::integer from public.playing_intervals i where i.session_participant_id = pp.id), 0),
           'is_admin', app_private.is_session_admin(s.id, pp.user_id),
           'is_verifier', app_private.is_session_verifier(s.id, pp.user_id) and not app_private.is_session_admin(s.id, pp.user_id),
           'entries', (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'type', e.entry_type, 'amount_cents', e.effective_amount_cents,
                 'original_amount_cents', e.original_amount_cents, 'status', e.verification_status, 'version', e.version, 'submitted_at', e.submitted_at) order by e.submitted_at), '[]')
               from public.financial_entries e where e.session_participant_id = pp.id and e.verification_status in ('verified','pending','awaiting_player')))
           order by pp.joined_at), '[]')
         from public.session_participants pp where pp.session_id = s.id and pp.status <> 'left'),
      'queue', (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'type', e.entry_type, 'amount_cents', e.effective_amount_cents,
           'version', e.version, 'submitted_at', e.submitted_at, 'display_name', app_private.display_name(pp.user_id), 'user_id', pp.user_id,
           'can_verify', app_private.can_verify(s.id, u, pp.user_id),
           'upfront_status', (select o.status from public.payment_obligations o where o.financial_entry_id = e.id and o.payment_category = 'banker_upfront_buy_in'),
           'upfront_id', (select o.id from public.payment_obligations o where o.financial_entry_id = e.id and o.payment_category = 'banker_upfront_buy_in' and o.recipient_id = u))
           order by e.submitted_at), '[]')
         from public.financial_entries e join public.session_participants pp on pp.id = e.session_participant_id
        where e.session_id = s.id and e.verification_status = 'pending'),
      'awaiting_player', (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'amount_cents', e.effective_amount_cents, 'display_name', app_private.display_name(pp.user_id))), '[]')
         from public.financial_entries e join public.session_participants pp on pp.id = e.session_participant_id
        where e.session_id = s.id and e.verification_status = 'awaiting_player'),
      'join_requests', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'user_id', r.user_id, 'display_name', app_private.display_name(r.user_id), 'created_at', r.created_at) order by r.created_at), '[]')
         from public.session_join_requests r where r.session_id = s.id and r.status = 'pending'),
      'corrections', (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'display_name', app_private.display_name(c.affected_user_id),
           'from_cents', c.original_effective_amount_cents, 'to_cents', c.proposed_amount_cents, 'reason', c.reason, 'status', c.status,
           'mine', c.proposed_by = u) order by c.created_at desc), '[]')
         from public.financial_corrections c where c.session_id = s.id and c.status = 'pending'),
      'totals', jsonb_build_object(
         'verified_buy_ins_cents', coalesce((select sum(effective_amount_cents) from public.financial_entries where session_id = s.id and entry_type <> 'cash_out' and verification_status = 'verified'), 0),
         'verified_cash_outs_cents', coalesce((select sum(effective_amount_cents) from public.financial_entries where session_id = s.id and entry_type = 'cash_out' and verification_status = 'verified'), 0)),
      'blockers', case when s.status in ('closing','reconciliation') then app_private.finalization_blockers(s.id) else '[]'::jsonb end,
      'reconciliation', case when v_recon is not null then app_private.reconciliation_json(v_recon) end,
      'financial_version', s.financial_version,
      'admins', (select coalesce(jsonb_agg(jsonb_build_object('user_id', a.user_id, 'display_name', app_private.display_name(a.user_id), 'scope', a.scope)), '[]')
         from public.session_administrators a where a.session_id = s.id and a.revoked_at is null)));
  elsif v_verifier then
    -- narrow scope: only the administrators' own pending entries
    v_res := v_res || jsonb_build_object('verifier', jsonb_build_object('queue',
      (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'type', e.entry_type, 'amount_cents', e.effective_amount_cents, 'version', e.version,
            'display_name', app_private.display_name(pp.user_id), 'can_verify', true,
            'upfront_status', (select o.status from public.payment_obligations o where o.financial_entry_id = e.id and o.payment_category = 'banker_upfront_buy_in'),
            'upfront_id', null)), '[]')
         from public.financial_entries e join public.session_participants pp on pp.id = e.session_participant_id
        where e.session_id = s.id and e.verification_status = 'pending' and app_private.can_verify(s.id, u, pp.user_id))));
  end if;
  return v_res;
end $$;

-- Sessions the user can see in the Play hub.
create or replace function public.get_play_hub() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  return jsonb_build_object(
    'active', public.get_my_active_session(),
    'drafts', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'settlement_mode', settlement_mode, 'session_type', session_type,
                 'league_name', (select name from public.leagues where id = s.league_id)) order by created_at desc), '[]')
               from public.sessions s where host_id = u and status = 'draft'),
    'league_sessions', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'status', s.status, 'league_name', l.name,
                 'league_color', l.accent_color, 'host_name', app_private.display_name(s.host_id), 'admission_mode', s.admission_mode,
                 'player_count', (select count(*) from public.session_participants where session_id = s.id and status <> 'left'),
                 'joined', app_private.is_session_participant(s.id, u)) order by s.published_at desc), '[]')
               from public.sessions s join public.leagues l on l.id = s.league_id
              where s.status in ('open','closing','reconciliation') and app_private.is_league_member(l.id, u)),
    'manageable_leagues', (select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name)), '[]')
               from public.leagues l where l.status = 'active' and app_private.is_league_admin(l.id, u)),
    'last_settings', (select last_session_settings from public.profiles where id = u),
    'recent', (select coalesce(jsonb_agg(x order by x->>'at' desc), '[]') from (
               select jsonb_build_object('id', s.id, 'name', s.name, 'status', s.status, 'at', coalesce(s.finalized_at, s.cancelled_at, s.published_at),
                      'net_cents', (select net_result_cents from public.finalized_player_results f where f.session_id = s.id and f.user_id = u)) x
                 from public.sessions s
                where s.status in ('finalized','cancelled') and (s.host_id = u or app_private.is_session_participant(s.id, u))
                order by coalesce(s.finalized_at, s.cancelled_at) desc limit 10) y));
end $$;

-- ---------------------------------------------------------------- personal statistics (league sessions only)
create or replace function app_private.period_bounds(p_period text, p_from timestamptz, p_to timestamptz, out v_from timestamptz, out v_to timestamptz)
language sql stable as $$
  select case p_period when 'week' then date_trunc('week', now()) when 'month' then date_trunc('month', now())
                       when 'year' then date_trunc('year', now()) when 'custom' then p_from else null end,
         case when p_period = 'custom' then p_to else null end
$$;

create or replace function public.get_my_stats(p_league uuid, p_period text, p_from timestamptz, p_to timestamptz) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); b record; v_last uuid;
begin
  select * into b from app_private.period_bounds(p_period, p_from, p_to);
  if p_period = 'last' then
    select session_id into v_last from public.finalized_player_results
     where user_id = u and league_id is not null and (p_league is null or league_id = p_league)
     order by session_activity_at desc, session_id desc limit 1;
  end if;
  return (with r as (
      select f.*, s.name as session_name from public.finalized_player_results f join public.sessions s on s.id = f.session_id
       where f.user_id = u and f.league_id is not null and (p_league is null or f.league_id = p_league)
         and (p_period is distinct from 'last' or f.session_id = v_last)
         and (b.v_from is null or f.session_activity_at >= b.v_from) and (b.v_to is null or f.session_activity_at < b.v_to))
    select jsonb_build_object(
      'net_cents', coalesce(sum(net_result_cents), 0), 'sessions', count(*),
      'wins', count(*) filter (where net_result_cents > 0),
      'win_rate', case when count(*) > 0 then round(100.0 * count(*) filter (where net_result_cents > 0) / count(*), 1) end,
      'seconds', coalesce(sum(playing_duration_seconds), 0),
      'pnl_per_hour_cents', case when sum(playing_duration_seconds) > 0 then round(sum(net_result_cents) * 3600.0 / sum(playing_duration_seconds)) end,
      'avg_cents', case when count(*) > 0 then round(avg(net_result_cents)) end,
      'largest_win_cents', max(net_result_cents) filter (where net_result_cents > 0),
      'largest_loss_cents', min(net_result_cents) filter (where net_result_cents < 0),
      'total_buy_ins_cents', coalesce(sum(total_buy_ins_cents), 0),
      'series', (select coalesce(jsonb_agg(jsonb_build_object('session_id', session_id, 'name', session_name, 'at', session_activity_at,
                    'net_cents', net_result_cents, 'cumulative_cents', cum) order by session_activity_at, session_id), '[]')
                 from (select *, sum(net_result_cents) over (order by session_activity_at, session_id) cum from r) z),
      'by_league', (select coalesce(jsonb_agg(jsonb_build_object('league_id', l.id, 'name', l.name, 'accent_color', l.accent_color,
                    'net_cents', g.net, 'sessions', g.n, 'seconds', g.secs, 'wins', g.wins) order by g.net desc), '[]')
                 from (select league_id, sum(net_result_cents) net, count(*) n, sum(playing_duration_seconds) secs, count(*) filter (where net_result_cents > 0) wins
                         from r group by league_id) g join public.leagues l on l.id = g.league_id))
    from r);
end $$;

-- ---------------------------------------------------------------- league dashboard (two-level financial privacy)
create or replace function public.get_league_dashboard(p_league uuid, p_period text, p_from timestamptz, p_to timestamptz) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); l public.leagues; b record; v_last uuid; v_settings public.league_dashboard_settings;
        v_fin jsonb := null; v_role text;
begin
  v_role := app_private.league_role(p_league, u);
  if v_role is null then perform app_private.fail('League not found.'); end if;
  select * into l from public.leagues where id = p_league;
  select * into v_settings from public.league_dashboard_settings where league_id = p_league;
  p_period := coalesce(p_period, v_settings.default_period);
  select * into b from app_private.period_bounds(p_period, p_from, p_to);
  if p_period = 'last' then
    select id into v_last from public.sessions where league_id = p_league and status = 'finalized' order by started_at desc nulls last, id desc limit 1;
  end if;

  create temp table if not exists _rp_sessions (id uuid primary key, name text, at timestamptz, secs integer, players integer, hidden integer) on commit drop;
  delete from _rp_sessions where true;  -- explicit WHERE: Supabase enables pg_safeupdate
  insert into _rp_sessions
  select s.id, s.name, coalesce(s.started_at, s.published_at),
         greatest(0, coalesce(extract(epoch from (s.playing_ended_at - s.started_at))::integer, 0)),
         (select count(*) from public.finalized_player_results f where f.session_id = s.id),
         (select count(*) from public.finalized_player_results f where f.session_id = s.id and not exists (
            select 1 from public.league_memberships m where m.league_id = p_league and m.user_id = f.user_id
               and m.membership_status = 'active' and m.financial_sharing_enabled))
    from public.sessions s
   where s.league_id = p_league and s.status = 'finalized'
     and (p_period is distinct from 'last' or s.id = v_last)
     and (b.v_from is null or coalesce(s.started_at, s.published_at) >= b.v_from) and (b.v_to is null or coalesce(s.started_at, s.published_at) < b.v_to);

  if l.financial_sharing_enabled then
    -- consenting dataset only; sessions where exactly one result is hidden are withheld (it would be recoverable by subtraction)
    with fr as (
      select f.user_id, f.session_id, f.net_result_cents, rs.at from public.finalized_player_results f join _rp_sessions rs on rs.id = f.session_id
       where rs.hidden <> 1 and exists (select 1 from public.league_memberships m where m.league_id = p_league and m.user_id = f.user_id
               and m.membership_status = 'active' and m.financial_sharing_enabled)),
    tot as (select user_id, sum(net_result_cents) net, count(*) n from fr group by user_id)
    select jsonb_build_object(
      'withheld_sessions', (select count(*) from _rp_sessions where hidden = 1),
      'sharing_players', (select count(*) from public.league_memberships m where m.league_id = p_league and m.membership_status = 'active' and m.financial_sharing_enabled),
      'winners', (select coalesce(jsonb_agg(jsonb_build_object('user_id', user_id, 'display_name', app_private.display_name(user_id), 'net_cents', net, 'sessions', n) order by net desc), '[]')
                    from (select * from tot where net > 0 order by net desc limit 10) w),
      'losers', (select coalesce(jsonb_agg(jsonb_build_object('user_id', user_id, 'display_name', app_private.display_name(user_id), 'net_cents', net, 'sessions', n) order by net asc), '[]')
                    from (select * from tot where net < 0 order by net asc limit 10) w),
      'cumulative', (select coalesce(jsonb_agg(jsonb_build_object('user_id', user_id, 'display_name', app_private.display_name(user_id), 'points', pts)), '[]')
                    from (select user_id, jsonb_agg(jsonb_build_object('at', at, 'cumulative_cents', cum) order by at, session_id) pts
                            from (select fr.*, sum(net_result_cents) over (partition by user_id order by at, session_id) cum from fr) c
                           group by user_id) g))
      into v_fin;
  end if;

  return jsonb_build_object(
    'league', jsonb_build_object('id', l.id, 'name', l.name, 'accent_color', l.accent_color, 'status', l.status, 'admission_mode', l.admission_mode,
        'financial_sharing_enabled', l.financial_sharing_enabled, 'invite_token', l.invite_token,
        'member_count', (select count(*) from public.league_memberships where league_id = l.id and membership_status = 'active')),
    'my_role', v_role,
    'my_sharing', (select financial_sharing_enabled from public.league_memberships where league_id = l.id and user_id = u),
    'settings', jsonb_build_object('modules', v_settings.modules, 'default_period', v_settings.default_period),
    'period', p_period,
    'active_sessions', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'status', s.status, 'admission_mode', s.admission_mode,
          'host_name', app_private.display_name(s.host_id), 'joined', app_private.is_session_participant(s.id, u),
          'player_count', (select count(*) from public.session_participants where session_id = s.id and status <> 'left')) order by s.published_at desc), '[]')
        from public.sessions s where s.league_id = l.id and s.status in ('open','closing','reconciliation')),
    'me', (select jsonb_build_object('net_cents', coalesce(sum(f.net_result_cents), 0), 'sessions', count(*), 'seconds', coalesce(sum(f.playing_duration_seconds), 0),
          'win_rate', case when count(*) > 0 then round(100.0 * count(*) filter (where f.net_result_cents > 0) / count(*), 1) end)
        from public.finalized_player_results f join _rp_sessions rs on rs.id = f.session_id where f.user_id = u),
    'sessions', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'at', at, 'seconds', secs, 'players', players) order by at), '[]') from _rp_sessions),
    'activity', jsonb_build_object(
       'most_hours', (select coalesce(jsonb_agg(jsonb_build_object('display_name', app_private.display_name(x.user_id), 'seconds', x.secs) order by x.secs desc), '[]')
            from (select f.user_id, sum(f.playing_duration_seconds) secs from public.finalized_player_results f join _rp_sessions rs on rs.id = f.session_id
                   where app_private.is_league_member(p_league, f.user_id) group by f.user_id order by 2 desc limit 10) x),
       'most_sessions', (select coalesce(jsonb_agg(jsonb_build_object('display_name', app_private.display_name(x.user_id), 'sessions', x.n) order by x.n desc), '[]')
            from (select f.user_id, count(*) n from public.finalized_player_results f join _rp_sessions rs on rs.id = f.session_id
                   where app_private.is_league_member(p_league, f.user_id) group by f.user_id order by 2 desc limit 10) x)),
    'financial', v_fin,
    'reliability', (select coalesce(jsonb_agg(jsonb_build_object('display_name', p.display_name, 'reliability', app_private.reliability(p.id)) order by p.display_name), '[]')
        from public.league_memberships m join public.profiles p on p.id = m.user_id where m.league_id = l.id and m.membership_status = 'active'),
    'membership_growth', (select coalesce(jsonb_agg(jsonb_build_object('at', d, 'members', total) order by d), '[]') from (
        select d, sum(delta) over (order by d) total from (
          select date_trunc('day', created_at) d, sum(case event_type when 'admitted' then 1 when 'unbanned' then 0
                   when 'role_changed' then 0 when 'ownership_transferred' then 0 else -1 end) delta
            from public.league_membership_events where league_id = l.id group by 1) e) g));
end $$;

create or replace function public.list_league_sessions(p_league uuid, p_limit integer, p_offset integer) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  if not app_private.is_league_member(p_league, u) then perform app_private.fail('League not found.'); end if;
  return jsonb_build_object('total', (select count(*) from public.sessions where league_id = p_league and status in ('finalized','cancelled')),
    'items', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'status', s.status, 'at', coalesce(s.started_at, s.published_at),
          'seconds', case when s.status = 'finalized' then greatest(0, coalesce(extract(epoch from (s.playing_ended_at - s.started_at))::integer, 0)) end,
          'players', (select count(*) from public.finalized_player_results f where f.session_id = s.id),
          'my_net_cents', (select net_result_cents from public.finalized_player_results f where f.session_id = s.id and f.user_id = u)) order by coalesce(s.started_at, s.published_at) desc), '[]')
      from (select * from public.sessions where league_id = p_league and status in ('finalized','cancelled')
             order by coalesce(started_at, published_at) desc limit least(coalesce(p_limit, 20), 100) offset coalesce(p_offset, 0)) s));
end $$;

-- ---------------------------------------------------------------- notifications
create or replace function public.mark_notifications_read(p_ids uuid[]) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  update public.notifications set read_at = now() where recipient_id = u and read_at is null and (p_ids is null or id = any(p_ids));
end $$;

create or replace function public.dismiss_notification(p_id uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  update public.notifications set dismissed_at = now(), read_at = coalesce(read_at, now()) where recipient_id = u and id = p_id;
end $$;

create or replace function public.list_notifications(p_limit integer default 50, p_offset integer default 0) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'type', notification_type, 'title', title, 'message', message,
            'route', route, 'created_at', created_at, 'read_at', read_at) order by created_at desc), '[]')
          from (select * from public.notifications where recipient_id = u and dismissed_at is null
                 order by created_at desc limit least(coalesce(p_limit, 50), 200) offset coalesce(p_offset, 0)) n);
end $$;
