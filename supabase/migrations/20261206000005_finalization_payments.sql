-- Real Poker: reconciliation, atomic finalization, settlement generation, payments, reliability, appeals.

-- ---------------------------------------------------------------- reconciliation
create or replace function app_private.finalization_blockers(p_session uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare s public.sessions; b jsonb := '[]'::jsonb; v_names text;
begin
  select * into s from public.sessions where id = p_session;
  if s.status not in ('closing','reconciliation') then b := b || to_jsonb('End the session before reconciling.'::text); end if;
  select string_agg(app_private.display_name(p.user_id) || ' (' || replace(e.entry_type,'_','-') || ' ' || app_private.fmt(e.effective_amount_cents) || ')', ', ')
    into v_names from public.financial_entries e join public.session_participants p on p.id = e.session_participant_id
   where e.session_id = p_session and e.verification_status in ('pending','awaiting_player');
  if v_names is not null then b := b || to_jsonb('Unverified submissions: ' || v_names); end if;
  select string_agg(app_private.display_name(p.user_id), ', ') into v_names
    from public.playing_intervals i join public.session_participants p on p.id = i.session_participant_id
   where p.session_id = p_session and i.effective_ended_at is null;
  if v_names is not null then b := b || to_jsonb('Missing verified cash-out: ' || v_names); end if;
  select string_agg(app_private.display_name(c.affected_user_id), ', ') into v_names
    from public.financial_corrections c where c.session_id = p_session and c.status = 'pending';
  if v_names is not null then b := b || to_jsonb('Corrections awaiting response from: ' || v_names); end if;
  if s.settlement_mode = 'banker' then
    select string_agg(app_private.display_name(o.sender_id) || ' ' || app_private.fmt(o.amount_cents), ', ') into v_names
      from public.payment_obligations o
     where o.session_id = p_session and o.payment_category = 'banker_funding_correction' and o.status <> 'confirmed_received' and o.status <> 'cancelled';
    if v_names is not null then b := b || to_jsonb('Unconfirmed banker funding corrections: ' || v_names); end if;
  end if;
  if not exists (select 1 from public.financial_entries where session_id = p_session and entry_type <> 'cash_out' and verification_status = 'verified') then
    b := b || to_jsonb('No verified buy-ins exist. Cancel the session instead.'::text);
  end if;
  return b;
end $$;

-- Current verified totals per financial participant (anyone with a verified buy-in).
create or replace function app_private.session_totals(p_session uuid)
returns table(participant_id uuid, user_id uuid, buy_ins bigint, cash_outs bigint)
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select p.id, p.user_id,
         coalesce(sum(e.effective_amount_cents) filter (where e.entry_type <> 'cash_out'), 0)::bigint,
         coalesce(sum(e.effective_amount_cents) filter (where e.entry_type = 'cash_out'), 0)::bigint
    from public.session_participants p
    join public.financial_entries e on e.session_participant_id = p.id and e.verification_status = 'verified'
   where p.session_id = p_session
   group by p.id, p.user_id
  having coalesce(sum(e.effective_amount_cents) filter (where e.entry_type <> 'cash_out'), 0) > 0
$$;

create or replace function app_private.reconciliation_json(p_recon uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select jsonb_build_object('id', r.id, 'version', r.financial_record_version, 'status', r.status,
    'total_buy_ins_cents', r.total_buy_ins_cents, 'total_cash_outs_cents', r.total_cash_outs_cents,
    'discrepancy_cents', r.discrepancy_cents, 'participant_count', r.participant_count,
    'players', (select jsonb_agg(jsonb_build_object('participant_id', a.session_participant_id,
                   'display_name', app_private.display_name(p.user_id), 'user_id', p.user_id,
                   'buy_ins_cents', a.total_buy_ins_cents, 'cash_outs_cents', a.total_cash_outs_cents,
                   'adjustment_cents', a.adjustment_cents,
                   'adjusted_cash_out_cents', a.total_cash_outs_cents + a.adjustment_cents,
                   'net_cents', a.total_cash_outs_cents + a.adjustment_cents - a.total_buy_ins_cents)
                 order by (a.total_cash_outs_cents + a.adjustment_cents - a.total_buy_ins_cents) desc)
                from public.reconciliation_adjustments a join public.session_participants p on p.id = a.session_participant_id
               where a.reconciliation_id = r.id))
  from public.reconciliations r where r.id = p_recon
$$;

create or replace function public.generate_reconciliation(p_session uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); s public.sessions; v_blockers jsonb; r public.reconciliations;
        v_b bigint; v_c bigint; v_n integer; v_d bigint; v_q bigint; v_rem integer; v_sign integer;
begin
  if not app_private.is_session_admin(p_session, u) then perform app_private.fail('Not permitted.'); end if;
  select * into s from public.sessions where id = p_session for update;
  if s.status in ('finalized','cancelled') then perform app_private.fail('Financial records are locked.'); end if;
  v_blockers := app_private.finalization_blockers(p_session);
  if jsonb_array_length(v_blockers) > 0 then return jsonb_build_object('ok', false, 'blockers', v_blockers); end if;
  select * into r from public.reconciliations where session_id = p_session and status = 'proposed';
  if r.id is not null and r.financial_record_version = s.financial_version then
    return jsonb_build_object('ok', true, 'reconciliation', app_private.reconciliation_json(r.id));
  end if;
  update public.reconciliations set status = 'stale' where session_id = p_session and status = 'proposed';
  select sum(buy_ins), sum(cash_outs), count(*) into v_b, v_c, v_n from app_private.session_totals(p_session);
  v_d := v_b - v_c; v_q := abs(v_d) / v_n; v_rem := (abs(v_d) % v_n)::integer; v_sign := sign(v_d)::integer;
  insert into public.reconciliations(session_id, financial_record_version, total_buy_ins_cents, total_cash_outs_cents, discrepancy_cents, participant_count, created_by)
  values (p_session, s.financial_version, v_b, v_c, v_d, v_n, u) returning * into r;
  -- equal split; the remainder cents go to randomly selected distinct players, persisted for this version
  insert into public.reconciliation_adjustments(reconciliation_id, session_participant_id, total_buy_ins_cents, total_cash_outs_cents, adjustment_cents, received_remainder_cent)
  select r.id, t.participant_id, t.buy_ins, t.cash_outs, v_sign * (v_q + case when t.rn <= v_rem then 1 else 0 end), t.rn <= v_rem
    from (select st.*, row_number() over (order by random()) rn from app_private.session_totals(p_session) st) t;
  if (select sum(adjustment_cents) from public.reconciliation_adjustments where reconciliation_id = r.id) <> v_d then
    raise exception 'Reconciliation invariant failed: adjustments do not sum to the discrepancy.';
  end if;
  update public.sessions set status = 'reconciliation' where id = p_session and status = 'closing';
  return jsonb_build_object('ok', true, 'reconciliation', app_private.reconciliation_json(r.id));
end $$;

-- ---------------------------------------------------------------- settlement generation
create or replace function app_private.add_obligation(p_session public.sessions, p_sender uuid, p_recipient uuid, p_amount bigint, p_cat text, p_key text)
returns void language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare v_id uuid;
begin
  if p_amount <= 0 or p_sender = p_recipient then raise exception 'Invalid settlement obligation generated.'; end if;
  insert into public.payment_obligations(session_id, league_id, sender_id, recipient_id, amount_cents, payment_category, due_at, generation_key)
  values (p_session.id, p_session.league_id, p_sender, p_recipient, p_amount, p_cat, now() + interval '24 hours', p_key)
  returning id into v_id;
  insert into public.payment_events(payment_obligation_id, event_type, to_status) values (v_id, 'created', 'outstanding');
  perform app_private.notify(p_sender, 'payment_new', 'You owe ' || app_private.fmt(p_amount),
     'Pay ' || app_private.display_name(p_recipient) || ' ' || app_private.fmt(p_amount) || ' for ' || p_session.name || ', then tap "I paid".',
     '/payments/' || v_id, 'payment', v_id, 'pay-new:' || v_id);
  perform app_private.notify(p_recipient, 'payment_new', 'You are owed ' || app_private.fmt(p_amount),
     app_private.display_name(p_sender) || ' owes you ' || app_private.fmt(p_amount) || ' for ' || p_session.name || '.',
     '/payments/' || v_id, 'payment', v_id, 'pay-new:' || v_id);
end $$;

-- Greedy debtor/creditor matching over adjusted results (<= n-1 transfers; not claimed globally minimal).
create or replace function app_private.generate_direct_settlement(p_session public.sessions) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare c_ids uuid[]; c_amt bigint[]; d_ids uuid[]; d_amt bigint[]; i integer := 1; j integer := 1; x bigint; k integer := 0;
begin
  select array_agg(user_id order by net_result_cents desc, session_participant_id), array_agg(net_result_cents order by net_result_cents desc, session_participant_id)
    into c_ids, c_amt from public.finalized_player_results where session_id = p_session.id and net_result_cents > 0;
  select array_agg(user_id order by net_result_cents asc, session_participant_id), array_agg(-net_result_cents order by net_result_cents asc, session_participant_id)
    into d_ids, d_amt from public.finalized_player_results where session_id = p_session.id and net_result_cents < 0;
  while i <= coalesce(array_length(d_ids, 1), 0) and j <= coalesce(array_length(c_ids, 1), 0) loop
    x := least(d_amt[i], c_amt[j]);
    k := k + 1;
    perform app_private.add_obligation(p_session, d_ids[i], c_ids[j], x, 'direct_settlement', 'final:' || k);
    d_amt[i] := d_amt[i] - x; c_amt[j] := c_amt[j] - x;
    if d_amt[i] = 0 then i := i + 1; end if;
    if c_amt[j] = 0 then j := j + 1; end if;
  end loop;
  if i <= coalesce(array_length(d_ids, 1), 0) or j <= coalesce(array_length(c_ids, 1), 0) then
    raise exception 'Settlement invariant failed: balances did not fully settle.';
  end if;
end $$;

create or replace function app_private.banker_net_funding(p_session uuid, p_banker uuid, p_user uuid) returns bigint
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select coalesce(sum(amount_cents) filter (where sender_id = p_user and recipient_id = p_banker
                    and payment_category in ('banker_upfront_buy_in','banker_funding_correction') and status = 'confirmed_received'), 0)
       - coalesce(sum(amount_cents) filter (where sender_id = p_banker and recipient_id = p_user
                    and payment_category = 'banker_refund' and status <> 'cancelled'), 0)
    from public.payment_obligations where session_id = p_session
$$;

-- Banker owes each player their adjusted cash-out (buy-ins were paid upfront).
-- A negative adjusted cash-out becomes an amount the player owes the banker. No self-payments.
create or replace function app_private.generate_banker_settlement(p_session public.sessions) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare r record;
begin
  for r in select * from public.finalized_player_results where session_id = p_session.id and user_id <> p_session.banker_id order by session_participant_id loop
    if app_private.banker_net_funding(p_session.id, p_session.banker_id, r.user_id) <> r.total_buy_ins_cents then
      raise exception 'Banker funding for % does not match verified buy-ins.', app_private.display_name(r.user_id);
    end if;
    if r.adjusted_cash_out_cents > 0 then
      perform app_private.add_obligation(p_session, p_session.banker_id, r.user_id, r.adjusted_cash_out_cents, 'banker_cash_out', 'final:' || r.session_participant_id);
    elsif r.adjusted_cash_out_cents < 0 then
      perform app_private.add_obligation(p_session, r.user_id, p_session.banker_id, -r.adjusted_cash_out_cents, 'banker_shortfall', 'final:' || r.session_participant_id);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------- finalization (single transaction)
create or replace function public.finalize_session(p_session uuid, p_reconciliation uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); s public.sessions; r public.reconciliations; v_blockers jsonb; v_bad integer;
begin
  select * into s from public.sessions where id = p_session for update;
  if s.id is null or not app_private.is_session_admin(p_session, u) then perform app_private.fail('Not permitted.'); end if;
  if s.status = 'finalized' then
    if exists (select 1 from public.reconciliations where id = p_reconciliation and session_id = p_session and status = 'accepted') then
      return jsonb_build_object('ok', true, 'already_finalized', true);
    end if;
    perform app_private.fail('This session is already finalized.');
  end if;
  if s.status <> 'reconciliation' then perform app_private.fail('Generate and review the reconciliation first.'); end if;
  select * into r from public.reconciliations where id = p_reconciliation and session_id = p_session for update;
  if r.id is null or r.status <> 'proposed' or r.financial_record_version <> s.financial_version then
    perform app_private.fail('The reconciliation you reviewed is out of date. Review the new one.');
  end if;
  v_blockers := app_private.finalization_blockers(p_session);
  if jsonb_array_length(v_blockers) > 0 then perform app_private.fail(v_blockers->>0); end if;

  -- the accepted preview must exactly match current verified records
  select count(*) into v_bad from app_private.session_totals(p_session) t
    full join (select * from public.reconciliation_adjustments where reconciliation_id = r.id) a on a.session_participant_id = t.participant_id
   where t.participant_id is null or a.id is null or t.buy_ins <> a.total_buy_ins_cents or t.cash_outs <> a.total_cash_outs_cents;
  if v_bad > 0 then perform app_private.fail('Financial records changed since this reconciliation. Review the new one.'); end if;

  insert into public.finalized_player_results(session_id, session_participant_id, user_id, league_id, total_buy_ins_cents,
     total_cash_outs_cents, adjustment_cents, adjusted_cash_out_cents, net_result_cents, playing_duration_seconds, session_activity_at)
  select s.id, a.session_participant_id, p.user_id, s.league_id, a.total_buy_ins_cents, a.total_cash_outs_cents, a.adjustment_cents,
         a.total_cash_outs_cents + a.adjustment_cents, a.total_cash_outs_cents + a.adjustment_cents - a.total_buy_ins_cents,
         coalesce((select sum(extract(epoch from (i.effective_ended_at - i.effective_started_at)))::integer
                     from public.playing_intervals i where i.session_participant_id = p.id), 0),
         coalesce(s.started_at, s.published_at)
    from public.reconciliation_adjustments a join public.session_participants p on p.id = a.session_participant_id
   where a.reconciliation_id = r.id;

  -- invariants
  if (select sum(adjustment_cents) from public.finalized_player_results where session_id = s.id) <> r.discrepancy_cents
     or (select sum(net_result_cents) from public.finalized_player_results where session_id = s.id) <> 0
     or (select sum(adjusted_cash_out_cents) from public.finalized_player_results where session_id = s.id) <> r.total_buy_ins_cents
     or (select count(*) from public.finalized_player_results where session_id = s.id) <> r.participant_count then
    raise exception 'Finalization invariant failed. Nothing was saved.';
  end if;

  if s.settlement_mode = 'direct' then
    perform app_private.generate_direct_settlement(s);
    select count(*) into v_bad from public.finalized_player_results f
     where f.session_id = s.id and f.net_result_cents <>
       coalesce((select sum(amount_cents) from public.payment_obligations o where o.session_id = s.id and o.payment_category = 'direct_settlement' and o.recipient_id = f.user_id), 0)
     - coalesce((select sum(amount_cents) from public.payment_obligations o where o.session_id = s.id and o.payment_category = 'direct_settlement' and o.sender_id = f.user_id), 0);
  else
    perform app_private.generate_banker_settlement(s);
    select count(*) into v_bad from public.finalized_player_results f
     where f.session_id = s.id and f.user_id <> s.banker_id and f.adjusted_cash_out_cents <>
       coalesce((select sum(amount_cents) from public.payment_obligations o where o.session_id = s.id and o.payment_category = 'banker_cash_out' and o.recipient_id = f.user_id), 0)
     - coalesce((select sum(amount_cents) from public.payment_obligations o where o.session_id = s.id and o.payment_category = 'banker_shortfall' and o.sender_id = f.user_id), 0);
  end if;
  if v_bad > 0 then raise exception 'Settlement invariant failed. Nothing was saved.'; end if;

  update public.reconciliations set status = 'accepted', accepted_by = u, accepted_at = now() where id = r.id;
  update public.session_join_requests set status = 'cancelled', resolved_at = now() where session_id = s.id and status = 'pending';
  perform app_private.notify(f.user_id, 'session_finalized', s.name || ' finalized',
     'Your final result: ' || app_private.fmt(f.net_result_cents, true) || '.', '/session/' || s.id, 'session', s.id, 'final:' || s.id)
    from public.finalized_player_results f where f.session_id = s.id;
  update public.sessions set status = 'finalized', finalized_at = now() where id = s.id;
  delete from public.active_session_locks where session_id = s.id;
  perform app_private.audit(u, 'session', s.id, 'finalized', jsonb_build_object('reconciliation', r.id, 'discrepancy', r.discrepancy_cents));
  return jsonb_build_object('ok', true, 'already_finalized', false);
end $$;

-- ---------------------------------------------------------------- payments
create or replace function public.mark_payment_sent(p_payment uuid) returns text
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); o public.payment_obligations;
begin
  select * into o from public.payment_obligations where id = p_payment for update;
  if o.id is null or o.sender_id <> u then perform app_private.fail('Payment not found.'); end if;
  if o.status = 'marked_sent' then return o.status; end if;
  if o.status not in ('outstanding','disputed') then perform app_private.fail('This payment is already ' || replace(o.status,'_',' ') || '.'); end if;
  update public.payment_obligations set status = 'marked_sent', last_marked_sent_at = now(),
         first_marked_sent_at = coalesce(first_marked_sent_at, now()) where id = o.id;
  insert into public.payment_events(payment_obligation_id, actor_id, event_type, from_status, to_status) values (o.id, u, 'marked_sent', o.status, 'marked_sent');
  perform app_private.notify(o.recipient_id, 'payment_marked_sent', 'Check for a payment',
     app_private.display_name(u) || ' has marked ' || app_private.fmt(o.amount_cents) || ' as sent. Check your external payment account before confirming.',
     '/payments/' || o.id, 'payment', o.id, 'sent:' || o.id || ':' || extract(epoch from now())::bigint);
  return 'marked_sent';
end $$;

create or replace function public.confirm_payment_received(p_payment uuid) returns text
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); o public.payment_obligations; v_owner uuid;
begin
  select * into o from public.payment_obligations where id = p_payment for update;
  if o.id is null or o.recipient_id <> u then perform app_private.fail('Only the recipient can confirm receipt.'); end if;
  if o.status = 'confirmed_received' then return o.status; end if;
  if o.status = 'cancelled' then perform app_private.fail('This obligation was cancelled.'); end if;
  update public.payment_obligations set status = 'confirmed_received', confirmed_received_at = now() where id = o.id;
  insert into public.payment_events(payment_obligation_id, actor_id, event_type, from_status, to_status) values (o.id, u, 'confirmed_received', o.status, 'confirmed_received');
  update public.payment_disputes set status = 'resolved_received', resolved_at = now() where payment_obligation_id = o.id and status = 'open';
  perform app_private.notify(o.sender_id, 'payment_received', 'Payment confirmed',
     app_private.display_name(u) || ' confirmed receiving ' || app_private.fmt(o.amount_cents) || '.', '/payments/' || o.id, 'payment', o.id, 'recv:' || o.id);
  if o.payment_category = 'banker_upfront_buy_in' then
    perform app_private.notify_verifiers(o.session_id, o.sender_id, o.financial_entry_id, 'Buy-in funded',
       'The banker received ' || app_private.fmt(o.amount_cents) || ' from ' || app_private.display_name(o.sender_id) || '. Verify the buy-in.');
  end if;
  return 'confirmed_received';
end $$;

create or replace function public.report_payment_not_received(p_payment uuid, p_explanation text) returns text
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); o public.payment_obligations;
begin
  select * into o from public.payment_obligations where id = p_payment for update;
  if o.id is null or o.recipient_id <> u then perform app_private.fail('Payment not found.'); end if;
  if o.status <> 'marked_sent' then perform app_private.fail('Only payments marked as sent can be disputed.'); end if;
  update public.payment_obligations set status = 'disputed' where id = o.id;
  insert into public.payment_events(payment_obligation_id, actor_id, event_type, from_status, to_status, note)
  values (o.id, u, 'not_received', 'marked_sent', 'disputed', left(p_explanation, 1000));
  insert into public.payment_disputes(payment_obligation_id, created_by, explanation) values (o.id, u, nullif(left(trim(p_explanation), 1000), ''));
  perform app_private.notify(o.sender_id, 'payment_disputed', 'Payment not received',
     app_private.display_name(u) || ' reports not receiving ' || app_private.fmt(o.amount_cents) || '. Check the transfer.',
     '/payments/' || o.id, 'payment', o.id, 'disp:' || o.id || ':' || extract(epoch from now())::bigint);
  return 'disputed';
end $$;

create or replace function app_private.payment_json(o public.payment_obligations, p_viewer uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  select jsonb_build_object('id', o.id, 'direction', case when o.sender_id = p_viewer then 'outgoing' else 'incoming' end,
    'counterparty_id', case when o.sender_id = p_viewer then o.recipient_id else o.sender_id end,
    'counterparty_name', app_private.display_name(case when o.sender_id = p_viewer then o.recipient_id else o.sender_id end),
    'amount_cents', o.amount_cents, 'category', o.payment_category, 'status', o.status,
    'overdue', o.status in ('outstanding','marked_sent','disputed') and o.due_at < now(),
    'created_at', o.created_at, 'due_at', o.due_at, 'first_marked_sent_at', o.first_marked_sent_at,
    'confirmed_received_at', o.confirmed_received_at, 'session_id', o.session_id,
    'session_name', (select name from public.sessions where id = o.session_id), 'league_id', o.league_id,
    'league_name', (select name from public.leagues where id = o.league_id))
$$;

create or replace function public.list_payments(p_direction text, p_status text, p_counterparty uuid, p_league uuid,
   p_standalone boolean, p_from timestamptz, p_to timestamptz, p_limit integer, p_offset integer) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  return (with f as (
    select o.* from public.payment_obligations o
     where (o.sender_id = u or o.recipient_id = u)
       and o.status <> 'cancelled'
       and (p_direction is null or (p_direction = 'outgoing' and o.sender_id = u) or (p_direction = 'incoming' and o.recipient_id = u))
       and (p_status is null or (p_status = 'unresolved' and o.status in ('outstanding','marked_sent','disputed')) or o.status = p_status)
       and (p_counterparty is null or o.sender_id = p_counterparty or o.recipient_id = p_counterparty)
       and (p_league is null or o.league_id = p_league)
       and (p_standalone is null or (p_standalone and o.league_id is null) or (not p_standalone and o.league_id is not null))
       and (p_from is null or o.created_at >= p_from) and (p_to is null or o.created_at < p_to))
   select jsonb_build_object('total', (select count(*) from f),
     'items', coalesce((select jsonb_agg(app_private.payment_json(x, u) order by x.created_at desc)
                          from (select * from f order by created_at desc limit least(coalesce(p_limit, 25), 100) offset coalesce(p_offset, 0)) x), '[]')));
end $$;

create or replace function public.get_payment(p_payment uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); o public.payment_obligations;
begin
  select * into o from public.payment_obligations where id = p_payment;
  if o.id is null or (o.sender_id <> u and o.recipient_id <> u) then perform app_private.fail('Payment not found.'); end if;
  return app_private.payment_json(o, u) || jsonb_build_object(
    -- the sender sees the recipient's payment contacts, only while the obligation is unresolved
    'recipient_contacts', case when o.sender_id = u and o.status in ('outstanding','marked_sent','disputed') then
        (select coalesce(jsonb_agg(jsonb_build_object('provider', provider, 'identifier', payment_identifier)), '[]')
           from public.user_payment_details where user_id = o.recipient_id) else '[]'::jsonb end,
    'events', (select coalesce(jsonb_agg(jsonb_build_object('type', event_type, 'at', created_at, 'by_me', actor_id = u, 'note', note) order by created_at), '[]')
                 from public.payment_events where payment_obligation_id = o.id),
    'appeal', (select jsonb_build_object('id', a.id, 'status', a.status, 'resolution_reason', a.resolution_reason)
                 from public.reliability_appeals a where a.payment_obligation_id = o.id order by a.created_at desc limit 1));
end $$;

-- ---------------------------------------------------------------- reliability
create or replace function app_private.reliability(p_user uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
  with ob as (
    select o.*, o.status = 'confirmed_received' as ok,
           o.status in ('outstanding','marked_sent','disputed') and now() > o.due_at
             and (o.first_marked_sent_at is null or now() > o.first_marked_sent_at + interval '24 hours') as failed
      from public.payment_obligations o
     where o.sender_id = p_user and o.status <> 'cancelled'
       and not exists (select 1 from public.reliability_evaluation_overrides x where x.payment_obligation_id = o.id)),
  agg as (
    select count(*) filter (where ok and created_at >= now() - interval '12 months') as succ,
           count(*) filter (where failed) as fail,
           count(*) filter (where status in ('outstanding','marked_sent','disputed') and not failed) as in_grace
      from ob)
  select jsonb_build_object(
    'evaluated', succ + fail, 'successful', succ, 'failed', fail, 'awaiting', in_grace,
    'new_player', succ + fail < 5,
    'score', case when succ + fail >= 5 then round(100.0 * succ / (succ + fail))::integer end,
    'unresolved_outgoing', (select count(*) from public.payment_obligations where sender_id = p_user and status in ('outstanding','marked_sent','disputed')))
  from agg
$$;

create or replace function public.get_my_reliability_details() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  return app_private.reliability(u) || jsonb_build_object('obligations',
    (select coalesce(jsonb_agg(app_private.payment_json(o, u) || jsonb_build_object(
        'evaluation', case when exists (select 1 from public.reliability_evaluation_overrides x where x.payment_obligation_id = o.id) then 'excluded'
                           when o.status = 'confirmed_received' then case when o.created_at >= now() - interval '12 months' then 'successful' else 'outside_window' end
                           when now() > o.due_at and (o.first_marked_sent_at is null or now() > o.first_marked_sent_at + interval '24 hours') then 'unsuccessful'
                           else 'not_yet_evaluated' end) order by o.created_at desc), '[]')
       from (select * from public.payment_obligations where sender_id = u and status <> 'cancelled' order by created_at desc limit 200) o));
end $$;

-- ---------------------------------------------------------------- appeals
create or replace function public.submit_reliability_appeal(p_payment uuid, p_reason_code text, p_explanation text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); o public.payment_obligations; v_reviewer uuid; v_id uuid;
begin
  select * into o from public.payment_obligations where id = p_payment;
  if o.id is null or o.sender_id <> u then perform app_private.fail('You can only appeal evaluations of your own payments.'); end if;
  if o.status = 'cancelled' then perform app_private.fail('Cancelled obligations are not evaluated.'); end if;
  if exists (select 1 from public.reliability_evaluation_overrides where payment_obligation_id = o.id) then
    perform app_private.fail('This obligation is already excluded.'); end if;
  if o.league_id is not null then
    select m.user_id into v_reviewer from public.league_memberships m
     where m.league_id = o.league_id and m.membership_status = 'active' and m.role in ('owner','moderator')
       and m.user_id not in (o.sender_id, o.recipient_id)
     order by case m.role when 'owner' then 0 else 1 end, m.joined_at limit 1;
  end if;
  insert into public.reliability_appeals(payment_obligation_id, appellant_id, reason_code, explanation, reviewer_id, status)
  values (o.id, u, p_reason_code, nullif(left(trim(p_explanation), 2000), ''), v_reviewer,
          case when v_reviewer is null then 'awaiting_reviewer' else 'under_review' end)
  returning id into v_id;
  if v_reviewer is not null then
    perform app_private.notify(v_reviewer, 'appeal_created', 'Reliability appeal to review',
       'You were assigned an independent review of a payment reliability appeal.', '/payments/reviews', 'reliability_appeal', v_id, 'appeal:' || v_id);
  end if;
  perform app_private.audit(u, 'reliability_appeal', v_id, 'created', jsonb_build_object('reviewer', v_reviewer));
  return v_id;
exception when unique_violation then
  perform app_private.fail('An appeal for this payment is already open.');
end $$;

create or replace function public.update_appeal_explanation(p_appeal uuid, p_explanation text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  update public.reliability_appeals set explanation = left(trim(p_explanation), 2000),
         status = case when status = 'clarification_requested' then 'under_review' else status end
   where id = p_appeal and appellant_id = u and status in ('awaiting_reviewer','under_review','clarification_requested');
  if not found then perform app_private.fail('Appeal not found.'); end if;
end $$;

create or replace function public.list_review_cases() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'status', a.status, 'created_at', a.created_at,
            'appellant', app_private.display_name(a.appellant_id)) order by a.created_at), '[]')
          from public.reliability_appeals a where a.reviewer_id = u and a.status in ('under_review','clarification_requested'));
end $$;

-- Narrow, logged case access for the assigned independent reviewer (or the appellant).
create or replace function public.get_appeal_case(p_appeal uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); a public.reliability_appeals; o public.payment_obligations;
begin
  select * into a from public.reliability_appeals where id = p_appeal;
  if a.id is null or (a.reviewer_id is distinct from u and a.appellant_id <> u) then perform app_private.fail('Case not found.'); end if;
  select * into o from public.payment_obligations where id = a.payment_obligation_id;
  if a.reviewer_id = u then perform app_private.audit(u, 'reliability_appeal', a.id, 'case_accessed'); end if;
  return jsonb_build_object('id', a.id, 'status', a.status, 'reason_code', a.reason_code, 'explanation', a.explanation,
    'resolution_reason', a.resolution_reason, 'is_reviewer', a.reviewer_id = u,
    'payment', jsonb_build_object('amount_cents', o.amount_cents, 'status', o.status, 'created_at', o.created_at, 'due_at', o.due_at,
        'first_marked_sent_at', o.first_marked_sent_at, 'confirmed_received_at', o.confirmed_received_at,
        'sender', app_private.display_name(o.sender_id), 'recipient', app_private.display_name(o.recipient_id),
        'session_name', (select name from public.sessions where id = o.session_id)),
    'events', (select coalesce(jsonb_agg(jsonb_build_object('type', event_type, 'at', created_at, 'note', note) order by created_at), '[]')
                 from public.payment_events where payment_obligation_id = o.id),
    'disputes', (select coalesce(jsonb_agg(jsonb_build_object('status', status, 'explanation', explanation, 'at', created_at)), '[]')
                 from public.payment_disputes where payment_obligation_id = o.id));
end $$;

create or replace function public.resolve_reliability_appeal(p_appeal uuid, p_decision text, p_reason text) returns void
language plpgsql security definer set search_path = pg_catalog, public, app_private, pg_temp as $$
declare u uuid := app_private.require_user(); a public.reliability_appeals; o public.payment_obligations;
begin
  select * into a from public.reliability_appeals where id = p_appeal for update;
  if a.id is null or a.reviewer_id is distinct from u then perform app_private.fail('Case not found.'); end if;
  select * into o from public.payment_obligations where id = a.payment_obligation_id;
  if u in (o.sender_id, o.recipient_id) then perform app_private.fail('You cannot review a case you are involved in.'); end if;
  if a.status not in ('under_review','clarification_requested') then perform app_private.fail('This appeal is already resolved.'); end if;
  if p_decision not in ('rejected','approved_exclusion','clarification_requested','resolved_by_parties') then perform app_private.fail('Invalid decision.'); end if;
  if char_length(trim(coalesce(p_reason,''))) < 3 then perform app_private.fail('Give a reason for the decision.'); end if;
  if p_decision = 'resolved_by_parties' and o.status <> 'confirmed_received' then
    perform app_private.fail('The recipient has not confirmed receipt; choose another outcome.'); end if;
  update public.reliability_appeals set status = p_decision, resolution_reason = trim(p_reason),
         resolved_at = case when p_decision = 'clarification_requested' then null else now() end where id = a.id;
  if p_decision = 'approved_exclusion' then
    insert into public.reliability_evaluation_overrides(payment_obligation_id, appeal_id, approved_by, reason) values (o.id, a.id, u, trim(p_reason));
  end if;
  perform app_private.audit(u, 'reliability_appeal', a.id, 'resolved', jsonb_build_object('decision', p_decision));
  perform app_private.notify(a.appellant_id, 'appeal_resolved',
     case p_decision when 'clarification_requested' then 'Appeal: clarification requested' else 'Appeal resolved' end,
     'Decision: ' || replace(p_decision, '_', ' ') || '. ' || trim(p_reason), '/payments/' || o.id, 'reliability_appeal', a.id,
     'appeal-res:' || a.id || ':' || p_decision);
end $$;
