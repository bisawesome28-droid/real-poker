-- The league owner may change the 6-digit join code exactly once.
-- The new code must be unique across every league that exists (active or archived).
alter table public.leagues add column invite_code_changed_at timestamptz;

-- Returns 'changed', or 'taken' when the code is already in use by another league.
-- ('taken' is returned, not raised, so the attempt is recorded; it counts toward the same
--  10-per-hour limit as join-code lookups, which stops the owner from probing which codes exist.)
create or replace function public.change_league_code(p_league uuid, p_code text) returns text
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_verified_user(); l public.leagues; v_code text := regexp_replace(coalesce(p_code, ''), '\s', '', 'g');
begin
  select * into l from public.leagues where id = p_league for update;
  if l.id is null or l.owner_id <> u then perform app_private.fail('Only the league owner can change the join code.'); end if;
  if l.status <> 'active' then perform app_private.fail('This league is archived.'); end if;
  if l.invite_code_changed_at is not null then perform app_private.fail('The join code has already been changed once and is now permanent.'); end if;
  if v_code !~ '^[0-9]{6}$' then perform app_private.fail('The code must be exactly 6 digits.'); end if;
  if v_code = l.invite_code then perform app_private.fail('That is already your current code.'); end if;
  if (select count(*) from app_private.league_code_misses where user_id = u and at > now() - interval '1 hour') >= 10 then
    perform app_private.fail('Too many attempts. Try again in an hour.');
  end if;
  begin
    update public.leagues set invite_code = v_code, invite_code_changed_at = now() where id = p_league;
  exception when unique_violation then
    insert into app_private.league_code_misses(user_id) values (u);
    return 'taken';
  end;
  perform app_private.audit(u, 'league', p_league, 'join_code_changed');
  return 'changed';
end $$;

-- Dashboard also reports whether the one-time code change has been used.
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
        'financial_sharing_enabled', l.financial_sharing_enabled, 'invite_token', l.invite_token, 'invite_code', l.invite_code, 'invite_code_changed', l.invite_code_changed_at is not null,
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
