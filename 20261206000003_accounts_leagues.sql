-- Real Poker: profile and league operations (API: public.*, SECURITY DEFINER, actor from auth.uid()).

-- ---------------------------------------------------------------- profile
create or replace function public.username_available(p_username text) returns boolean
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select app_private.username_ok(p_username)
     and not exists (select 1 from public.profiles where lower(username) = lower(p_username))
$$;

create or replace function public.update_profile(p_username text, p_display_name text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  p_username := trim(p_username); p_display_name := trim(p_display_name);
  if not app_private.username_ok(p_username) then perform app_private.fail('Choose a username of 3-20 letters, numbers or underscores.'); end if;
  if char_length(p_display_name) not between 1 and 40 then perform app_private.fail('Display name must be 1-40 characters.'); end if;
  update public.profiles set username = p_username, display_name = p_display_name, updated_at = now() where id = u;
exception when unique_violation then
  perform app_private.fail('That username is already taken.');
end $$;

create or replace function public.request_account_deletion() returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  if exists (select 1 from public.leagues where owner_id = u and status = 'active') then
    perform app_private.fail('Transfer or archive the leagues you own before deleting your account.');
  end if;
  if exists (select 1 from public.active_session_locks where user_id = u) then
    perform app_private.fail('Finish your active game before deleting your account.');
  end if;
  -- Financial history and obligations are retained under a restricted historical identity.
  delete from public.user_payment_details where user_id = u;
  update public.league_memberships set membership_status = 'left', left_at = now(), financial_sharing_enabled = false
   where user_id = u and membership_status = 'active';
  update public.profiles set account_status = 'deletion_requested',
         username = 'deleted_' || left(replace(u::text,'-',''), 12), display_name = 'Deleted user', updated_at = now()
   where id = u;
  perform app_private.audit(u, 'profile', u, 'deletion_requested');
end $$;

-- Ordinary profile + reliability summary, only for users with a shared relationship.
create or replace function public.get_player_card(p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); p public.profiles;
begin
  if not app_private.shares_relationship(u, p_user) then perform app_private.fail('Player not found.'); end if;
  select * into p from public.profiles where id = p_user;
  return jsonb_build_object('id', p.id, 'username', p.username, 'display_name', p.display_name,
                            'reliability', app_private.reliability(p_user));
end $$;

-- ---------------------------------------------------------------- league helpers
create or replace function app_private.default_dashboard_modules() returns jsonb language sql immutable as $$
  select '[{"key":"biggest_winners","enabled":true},{"key":"biggest_losers","enabled":true},
           {"key":"cumulative_pnl","enabled":true},{"key":"session_frequency","enabled":true},
           {"key":"most_hours","enabled":true},{"key":"attendance_trends","enabled":true},
           {"key":"most_sessions","enabled":true},{"key":"total_league_hours","enabled":true},
           {"key":"avg_session_duration","enabled":true},{"key":"payment_reliability","enabled":false},
           {"key":"outstanding_payments","enabled":false},{"key":"membership_growth","enabled":false}]'::jsonb
$$;

create or replace function app_private.league_name_ok(p_name text) returns boolean language sql immutable as $$
  select char_length(trim(p_name)) between 1 and 30
     and trim(p_name) !~* '(fuck|shit|cunt|nigg|fag|retard|whore|slut|nazi)' and trim(p_name) !~ '[<>]'
$$;

create or replace function app_private.admit_league_member(p_league uuid, p_user uuid, p_actor uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
begin
  insert into public.league_memberships(league_id, user_id, role, membership_status)
  values (p_league, p_user, 'member', 'active')
  on conflict (league_id, user_id) do update
     set membership_status = 'active', role = 'member', joined_at = now(), left_at = null, financial_sharing_enabled = false
   where public.league_memberships.membership_status in ('left','removed');
  insert into public.league_membership_events(league_id, user_id, actor_id, event_type) values (p_league, p_user, p_actor, 'admitted');
end $$;

-- ---------------------------------------------------------------- league operations
create or replace function public.create_league(p_name text, p_color text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_verified_user(); v_id uuid;
begin
  perform 1 from public.profiles where id = u for update;  -- serialize concurrent creations by this owner
  if (select count(*) from public.leagues where owner_id = u and status = 'active') >= 5 then
    perform app_private.fail('You can own at most 5 active leagues.');
  end if;
  if not app_private.league_name_ok(p_name) then perform app_private.fail('League names must be 1-30 characters.'); end if;
  insert into public.leagues(owner_id, name, accent_color) values (u, trim(p_name), coalesce(p_color, 'red')) returning id into v_id;
  insert into public.league_memberships(league_id, user_id, role) values (v_id, u, 'owner');
  insert into public.league_membership_events(league_id, user_id, actor_id, event_type) values (v_id, u, u, 'admitted');
  insert into public.league_dashboard_settings(league_id, modules, updated_by) values (v_id, app_private.default_dashboard_modules(), u);
  perform app_private.audit(u, 'league', v_id, 'created');
  return v_id;
end $$;

create or replace function public.update_league(p_league uuid, p_name text, p_color text, p_admission text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); l public.leagues;
begin
  select * into l from public.leagues where id = p_league for update;
  if l.id is null or l.owner_id <> u then perform app_private.fail('Only the league owner can change these settings.'); end if;
  if l.status <> 'active' then perform app_private.fail('This league is archived.'); end if;
  if p_name is not null and not app_private.league_name_ok(p_name) then perform app_private.fail('League names must be 1-30 characters.'); end if;
  update public.leagues set name = coalesce(trim(p_name), name), accent_color = coalesce(p_color, accent_color),
         admission_mode = coalesce(p_admission, admission_mode)
   where id = p_league;
end $$;

create or replace function public.set_league_financial_sharing(p_league uuid, p_enabled boolean) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  if not app_private.is_league_admin(p_league, u) then perform app_private.fail('Only the owner or a moderator can change league sharing.'); end if;
  update public.leagues set financial_sharing_enabled = p_enabled where id = p_league;
  perform app_private.audit(u, 'league', p_league, 'league_sharing_changed', jsonb_build_object('enabled', p_enabled));
end $$;

create or replace function public.set_my_league_sharing(p_league uuid, p_enabled boolean) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  update public.league_memberships set financial_sharing_enabled = p_enabled
   where league_id = p_league and user_id = u and membership_status = 'active';
  if not found then perform app_private.fail('You are not a member of this league.'); end if;
end $$;

create or replace function public.update_dashboard_settings(p_league uuid, p_modules jsonb, p_default_period text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); v_keys text[];
begin
  if app_private.league_role(p_league, u) is distinct from 'owner' then perform app_private.fail('Only the league owner can configure the dashboard.'); end if;
  select array_agg(m->>'key' order by m->>'key') into v_keys from jsonb_array_elements(p_modules) m;
  if v_keys is distinct from (select array_agg(m->>'key' order by m->>'key') from jsonb_array_elements(app_private.default_dashboard_modules()) m)
     or exists (select 1 from jsonb_array_elements(p_modules) m where jsonb_typeof(m->'enabled') <> 'boolean') then
    perform app_private.fail('Invalid dashboard configuration.');
  end if;
  update public.league_dashboard_settings
     set modules = (select jsonb_agg(jsonb_build_object('key', m->>'key', 'enabled', (m->>'enabled')::boolean)) from jsonb_array_elements(p_modules) m),
         default_period = p_default_period, updated_at = now(), updated_by = u
   where league_id = p_league;
end $$;

-- Invitation preview: minimal non-private information.
create or replace function public.get_league_invite(p_token text) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); l public.leagues; m public.league_memberships; v_pending boolean;
begin
  select * into l from public.leagues where invite_token = p_token;
  if l.id is null then perform app_private.fail('This invitation link is not valid.'); end if;
  select * into m from public.league_memberships where league_id = l.id and user_id = u;
  v_pending := exists (select 1 from public.league_join_requests where league_id = l.id and user_id = u and status = 'pending');
  return jsonb_build_object('league_id', l.id, 'name', l.name, 'accent_color', l.accent_color, 'status', l.status,
    'admission_mode', l.admission_mode,
    'member_count', (select count(*) from public.league_memberships where league_id = l.id and membership_status = 'active'),
    'my_status', case when m.membership_status = 'active' then 'member' when m.membership_status = 'banned' then 'banned'
                      when v_pending then 'pending' else 'none' end);
end $$;

create or replace function public.join_league(p_token text) returns text
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_verified_user(); l public.leagues; v_status text; r uuid;
begin
  select * into l from public.leagues where invite_token = p_token for update;
  if l.id is null then perform app_private.fail('This invitation link is not valid.'); end if;
  if l.status <> 'active' then perform app_private.fail('This league is archived and not accepting members.'); end if;
  select membership_status into v_status from public.league_memberships where league_id = l.id and user_id = u;
  if v_status = 'active' then return 'member'; end if;
  if v_status = 'banned' then perform app_private.fail('You cannot join this league.'); end if;
  if l.admission_mode = 'auto' then
    perform app_private.admit_league_member(l.id, u, u);
    return 'member';
  end if;
  insert into public.league_join_requests(league_id, user_id) values (l.id, u) on conflict do nothing returning id into r;
  if r is not null then
    perform app_private.notify(m.user_id, 'league_request', 'Membership request',
        app_private.display_name(u) || ' wants to join ' || l.name || '.', '/leagues/' || l.id || '/members', 'league_join_request', r, 'ljr:' || r)
      from public.league_memberships m where m.league_id = l.id and m.membership_status = 'active' and m.role in ('owner','moderator');
  end if;
  return 'pending';
end $$;

create or replace function public.resolve_league_request(p_request uuid, p_approve boolean) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); r public.league_join_requests; l public.leagues;
begin
  select * into r from public.league_join_requests where id = p_request for update;
  if r.id is null or not app_private.is_league_admin(r.league_id, u) then perform app_private.fail('Request not found.'); end if;
  if r.status <> 'pending' then perform app_private.fail('This request was already resolved.'); end if;
  select * into l from public.leagues where id = r.league_id;
  if p_approve then
    if l.status <> 'active' then perform app_private.fail('This league is archived.'); end if;
    if exists (select 1 from public.league_memberships where league_id = r.league_id and user_id = r.user_id and membership_status = 'banned') then
      perform app_private.fail('This user is banned from the league.'); end if;
    perform app_private.admit_league_member(r.league_id, r.user_id, u);
  end if;
  update public.league_join_requests set status = case when p_approve then 'approved' else 'rejected' end,
         resolved_at = now(), resolved_by = u where id = p_request;
  perform app_private.notify(r.user_id, 'league_request_resolved',
      case when p_approve then 'Welcome to ' || l.name else 'Membership request declined' end,
      case when p_approve then 'Your membership in ' || l.name || ' was approved.' else 'Your request to join ' || l.name || ' was declined.' end,
      case when p_approve then '/leagues/' || l.id else '/leagues' end, 'league', l.id, 'ljr-res:' || r.id);
end $$;

create or replace function public.set_member_role(p_league uuid, p_user uuid, p_role text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  if app_private.league_role(p_league, u) is distinct from 'owner' then perform app_private.fail('Only the owner can appoint or remove moderators.'); end if;
  if p_role not in ('moderator','member') or p_user = u then perform app_private.fail('Invalid role change.'); end if;
  update public.league_memberships set role = p_role
   where league_id = p_league and user_id = p_user and membership_status = 'active' and role <> 'owner';
  if not found then perform app_private.fail('Member not found.'); end if;
  insert into public.league_membership_events(league_id, user_id, actor_id, event_type, detail)
  values (p_league, p_user, u, 'role_changed', jsonb_build_object('role', p_role));
end $$;

create or replace function app_private.end_membership(p_league uuid, p_user uuid, p_actor uuid, p_status text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
begin
  if exists (select 1 from public.sessions s where s.league_id = p_league and s.status in ('draft','open','closing','reconciliation')
              and (s.host_id = p_user or app_private.is_session_admin(s.id, p_user)
                   or exists (select 1 from public.session_participants sp where sp.session_id = s.id and sp.user_id = p_user and sp.status not in ('completed','left')))) then
    perform app_private.fail('This member is involved in an unfinished league session. Resolve it first.');
  end if;
  update public.league_memberships set membership_status = p_status, left_at = now(), role = 'member'
   where league_id = p_league and user_id = p_user;
  update public.league_join_requests set status = 'cancelled', resolved_at = now() where league_id = p_league and user_id = p_user and status = 'pending';
  insert into public.league_membership_events(league_id, user_id, actor_id, event_type)
  values (p_league, p_user, p_actor, case p_status when 'left' then 'left' when 'banned' then 'banned' else 'removed' end);
end $$;

create or replace function public.remove_member(p_league uuid, p_user uuid, p_ban boolean) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); v_my text := app_private.league_role(p_league, u);
        v_their text; v_status text;
begin
  select role, membership_status into v_their, v_status from public.league_memberships where league_id = p_league and user_id = p_user;
  if v_my not in ('owner','moderator') or v_their is null or p_user = u then perform app_private.fail('You cannot remove this member.'); end if;
  if v_their = 'owner' or (v_my = 'moderator' and v_their = 'moderator') then perform app_private.fail('You cannot remove this member.'); end if;
  if v_status = 'banned' then perform app_private.fail('Already banned.'); end if;
  if v_status <> 'active' and not p_ban then perform app_private.fail('This user is not an active member.'); end if;
  perform app_private.end_membership(p_league, p_user, u, case when p_ban then 'banned' else 'removed' end);
end $$;

create or replace function public.unban_member(p_league uuid, p_user uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  if not app_private.is_league_admin(p_league, u) then perform app_private.fail('Not permitted.'); end if;
  update public.league_memberships set membership_status = 'removed' where league_id = p_league and user_id = p_user and membership_status = 'banned';
  if not found then perform app_private.fail('User is not banned.'); end if;
  insert into public.league_membership_events(league_id, user_id, actor_id, event_type) values (p_league, p_user, u, 'unbanned');
end $$;

create or replace function public.leave_league(p_league uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); v_role text := app_private.league_role(p_league, u);
begin
  if v_role is null then perform app_private.fail('You are not a member.'); end if;
  if v_role = 'owner' then perform app_private.fail('Transfer ownership or archive the league before leaving.'); end if;
  perform app_private.end_membership(p_league, u, u, 'left');
end $$;

create or replace function public.offer_league_ownership(p_league uuid, p_to uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); v_id uuid;
begin
  if app_private.league_role(p_league, u) is distinct from 'owner' then perform app_private.fail('Only the owner can transfer ownership.'); end if;
  if p_to = u or not app_private.is_league_member(p_league, p_to) then perform app_private.fail('Choose an active member.'); end if;
  update public.league_ownership_transfers set status = 'cancelled', resolved_at = now() where league_id = p_league and status = 'pending';
  insert into public.league_ownership_transfers(league_id, from_user, to_user) values (p_league, u, p_to) returning id into v_id;
  perform app_private.notify(p_to, 'ownership_offer', 'League ownership offered',
     app_private.display_name(u) || ' offered you ownership of ' || (select name from public.leagues where id = p_league) || '.',
     '/leagues/' || p_league || '/settings', 'league_ownership_transfer', v_id, 'own:' || v_id);
  return v_id;
end $$;

create or replace function public.respond_league_ownership(p_transfer uuid, p_accept boolean) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); t public.league_ownership_transfers; l public.leagues;
begin
  select * into t from public.league_ownership_transfers where id = p_transfer for update;
  if t.id is null or t.to_user <> u then perform app_private.fail('Transfer not found.'); end if;
  if t.status <> 'pending' then perform app_private.fail('This offer is no longer pending.'); end if;
  if not p_accept then
    update public.league_ownership_transfers set status = 'declined', resolved_at = now() where id = p_transfer; return;
  end if;
  perform 1 from public.profiles where id = u for update;
  select * into l from public.leagues where id = t.league_id for update;
  if l.owner_id <> t.from_user or l.status <> 'active' then perform app_private.fail('This offer is no longer valid.'); end if;
  if not app_private.is_league_member(l.id, u) then perform app_private.fail('You must be an active member.'); end if;
  if (select count(*) from public.leagues where owner_id = u and status = 'active') >= 5 then
    perform app_private.fail('You already own 5 active leagues.'); end if;
  update public.league_memberships set role = 'moderator' where league_id = l.id and user_id = t.from_user;
  update public.league_memberships set role = 'owner' where league_id = l.id and user_id = u;
  update public.leagues set owner_id = u where id = l.id;
  update public.league_ownership_transfers set status = 'accepted', resolved_at = now() where id = p_transfer;
  insert into public.league_membership_events(league_id, user_id, actor_id, event_type, detail)
  values (l.id, u, u, 'ownership_transferred', jsonb_build_object('from', t.from_user));
  perform app_private.audit(u, 'league', l.id, 'ownership_transferred', jsonb_build_object('from', t.from_user));
  perform app_private.notify(t.from_user, 'ownership_accepted', 'Ownership transferred',
     app_private.display_name(u) || ' is now the owner of ' || l.name || '.', '/leagues/' || l.id, 'league', l.id, 'own-acc:' || t.id);
end $$;

create or replace function public.archive_league(p_league uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  if app_private.league_role(p_league, u) is distinct from 'owner' then perform app_private.fail('Only the owner can archive the league.'); end if;
  if exists (select 1 from public.sessions where league_id = p_league and status in ('draft','open','closing','reconciliation')) then
    perform app_private.fail('Finish or cancel all league sessions before archiving.'); end if;
  update public.leagues set status = 'archived', archived_at = now() where id = p_league and status = 'active';
  update public.league_join_requests set status = 'cancelled', resolved_at = now() where league_id = p_league and status = 'pending';
  perform app_private.audit(u, 'league', p_league, 'archived');
end $$;

-- Member list for active members (no financial data).
create or replace function public.get_league_members(p_league uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); v_admin boolean;
begin
  if not app_private.is_league_member(p_league, u) then perform app_private.fail('League not found.'); end if;
  v_admin := app_private.is_league_admin(p_league, u);
  return jsonb_build_object(
    'members', (select coalesce(jsonb_agg(jsonb_build_object('user_id', p.id, 'username', p.username, 'display_name', p.display_name,
                   'role', m.role, 'joined_at', m.joined_at) order by case m.role when 'owner' then 0 when 'moderator' then 1 else 2 end, p.display_name), '[]')
                from public.league_memberships m join public.profiles p on p.id = m.user_id
               where m.league_id = p_league and m.membership_status = 'active'),
    'requests', case when v_admin then (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'user_id', p.id, 'username', p.username,
                   'display_name', p.display_name, 'created_at', r.created_at) order by r.created_at), '[]')
                from public.league_join_requests r join public.profiles p on p.id = r.user_id
               where r.league_id = p_league and r.status = 'pending') else '[]'::jsonb end,
    'banned', case when v_admin then (select coalesce(jsonb_agg(jsonb_build_object('user_id', p.id, 'display_name', p.display_name, 'username', p.username)), '[]')
                from public.league_memberships m join public.profiles p on p.id = m.user_id
               where m.league_id = p_league and m.membership_status = 'banned') else '[]'::jsonb end,
    'pending_transfer', (select jsonb_build_object('id', t.id, 'to_user', t.to_user, 'from_user', t.from_user)
                from public.league_ownership_transfers t where t.league_id = p_league and t.status = 'pending'
                 and (t.to_user = u or t.from_user = u)));
end $$;
