-- Real Poker: Row Level Security, grants, realtime, scheduler.
-- Deny by default: clients get SELECT on specific tables filtered by RLS; all writes go through RPCs,
-- except a user's own payment contact details.

do $$ declare t text; begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop;
end $$;

revoke create on schema public from public;
grant usage on schema app_private to authenticated;
revoke execute on all functions in schema app_private from public;
-- predicates used inside RLS policies (read-only, about the caller's own relationships)
grant execute on function app_private.is_league_member(uuid, uuid), app_private.is_league_admin(uuid, uuid),
  app_private.is_session_admin(uuid, uuid), app_private.is_session_verifier(uuid, uuid),
  app_private.is_session_participant(uuid, uuid), app_private.can_view_entry(uuid, uuid),
  app_private.shares_relationship(uuid, uuid), app_private.league_role(uuid, uuid) to authenticated;

-- RPCs: authenticated only
revoke execute on all functions in schema public from public, anon;
grant execute on all functions in schema public to authenticated;

-- ---------------------------------------------------------------- SELECT policies
grant select on public.profiles to authenticated;
create policy profiles_read on public.profiles for select to authenticated
  using (id = auth.uid() or app_private.shares_relationship(auth.uid(), id));

grant select, insert, update, delete on public.user_payment_details to authenticated;
create policy payment_details_own on public.user_payment_details for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

grant select on public.leagues to authenticated;
create policy leagues_read on public.leagues for select to authenticated
  using (app_private.is_league_member(id, auth.uid()));

grant select on public.league_memberships to authenticated;
create policy memberships_read on public.league_memberships for select to authenticated
  using (user_id = auth.uid() or app_private.is_league_member(league_id, auth.uid()));

grant select on public.league_join_requests to authenticated;
create policy league_requests_read on public.league_join_requests for select to authenticated
  using (user_id = auth.uid() or app_private.is_league_admin(league_id, auth.uid()));

grant select on public.league_dashboard_settings to authenticated;
create policy dashboard_settings_read on public.league_dashboard_settings for select to authenticated
  using (app_private.is_league_member(league_id, auth.uid()));

grant select on public.league_ownership_transfers to authenticated;
create policy transfers_read on public.league_ownership_transfers for select to authenticated
  using (from_user = auth.uid() or to_user = auth.uid());

grant select on public.sessions to authenticated;
create policy sessions_read on public.sessions for select to authenticated
  using (host_id = auth.uid() or app_private.is_session_verifier(id, auth.uid())
         or app_private.is_session_participant(id, auth.uid())
         or (status <> 'draft' and league_id is not null and app_private.is_league_member(league_id, auth.uid())));

grant select on public.session_participants to authenticated;
create policy participants_read on public.session_participants for select to authenticated
  using (user_id = auth.uid() or app_private.is_session_participant(session_id, auth.uid()) or app_private.is_session_verifier(session_id, auth.uid()));

grant select on public.session_join_requests to authenticated;
create policy session_requests_read on public.session_join_requests for select to authenticated
  using (user_id = auth.uid() or app_private.is_session_admin(session_id, auth.uid()));

grant select on public.financial_entries to authenticated;
create policy entries_read on public.financial_entries for select to authenticated
  using (app_private.can_view_entry(id, auth.uid()));

grant select on public.financial_corrections to authenticated;
create policy corrections_read on public.financial_corrections for select to authenticated
  using (affected_user_id = auth.uid() or app_private.is_session_admin(session_id, auth.uid()));

grant select on public.finalized_player_results to authenticated;
create policy results_read on public.finalized_player_results for select to authenticated
  using (user_id = auth.uid() or app_private.is_session_admin(session_id, auth.uid()));

grant select on public.payment_obligations to authenticated;
create policy obligations_read on public.payment_obligations for select to authenticated
  using (sender_id = auth.uid() or recipient_id = auth.uid());

grant select on public.notifications to authenticated;
create policy notifications_read on public.notifications for select to authenticated
  using (recipient_id = auth.uid());

-- Intentionally no client policies (deny all): active_session_locks, playing_intervals, reconciliations,
-- reconciliation_adjustments, payment_events, payment_disputes, reliability_appeals,
-- reliability_evaluation_overrides, audit_logs, league_membership_events, session_administrators,
-- session_extensions. These are exposed only through authorization-shaped RPCs.

-- ---------------------------------------------------------------- realtime (RLS-filtered change events)
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.notifications, public.sessions, public.payment_obligations;
  end if;
exception when others then raise notice 'realtime publication not configured: %', sqlerrm;
end $$;

-- ---------------------------------------------------------------- scheduler (pg_cron on Supabase)
do $$ begin
  create extension if not exists pg_cron;
  perform cron.schedule('real-poker-due-sessions', '* * * * *', 'select public.process_due_sessions()');
exception when others then raise notice 'pg_cron unavailable; schedule public.process_due_sessions() externally: %', sqlerrm;
end $$;

-- Registration form checks username availability before an account exists.
grant execute on function public.username_available(text) to anon;
