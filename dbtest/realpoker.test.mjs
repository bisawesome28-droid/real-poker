import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './harness.mjs';

// ---------------------------------------------------------------- helpers
async function league(t, ownerName, memberNames, { admission = 'auto' } = {}) {
  const owner = await t.user(ownerName);
  const id = await t.rpc(owner, 'create_league', ownerName + ' league', 'green');
  await t.rpc(owner, 'update_league', id, null, null, admission);
  const [{ invite_token }] = await t.sql('select invite_token from leagues where id=$1', [id]);
  const members = {};
  for (const n of memberNames) { members[n] = await t.user(n); await t.rpc(members[n], 'join_league', invite_token); }
  return { owner, id, token: invite_token, members };
}

async function openSession(t, host, { type = 'league', leagueId = null, mode = 'direct', admission = 'auto' } = {}) {
  const sid = await t.rpc(host, 'create_session', type, leagueId, 'Game', admission, mode);
  const pub = await t.rpc(host, 'publish_session', sid, mode);
  return { sid, token: pub.invite_token };
}

async function pendingEntry(t, uid, sid) {
  const [e] = await t.sql(`select e.id, e.version from financial_entries e join session_participants p on p.id=e.session_participant_id
     where p.user_id=$1 and e.session_id=$2 and e.verification_status='pending' order by submitted_at desc limit 1`, [uid, sid]);
  return e;
}

async function buyIn(t, verifier, uid, sid, cents, { banker = null } = {}) {
  const r = await t.rpc(uid, 'submit_entry', sid, 'buy_in', cents, t.key());
  if (banker && banker !== uid) {
    const [o] = await t.sql(`select id from payment_obligations where financial_entry_id=$1`, [r.entry_id]);
    await t.rpc(uid, 'mark_payment_sent', o.id);
    await t.rpc(banker, 'confirm_payment_received', o.id);
  }
  const e = await pendingEntry(t, uid, sid);
  assert.equal(await t.rpc(verifier, 'verify_entry', e.id, e.version, true, null), 'verified');
}

async function cashOut(t, verifier, uid, sid, cents) {
  await t.rpc(uid, 'submit_entry', sid, 'cash_out', cents, t.key());
  const e = await pendingEntry(t, uid, sid);
  assert.equal(await t.rpc(verifier, 'verify_entry', e.id, e.version, true, null), 'verified');
}

async function finalize(t, host, sid) {
  const sess = (await t.sql('select status from sessions where id=$1', [sid]))[0];
  if (sess.status === 'open') await t.rpc(host, 'end_session', sid);
  const g = await t.rpc(host, 'generate_reconciliation', sid);
  assert.ok(g.ok, JSON.stringify(g.blockers));
  const f = await t.rpc(host, 'finalize_session', sid, g.reconciliation.id);
  assert.ok(f.ok);
  return g.reconciliation;
}

async function results(t, sid) {
  return t.sql('select user_id, total_buy_ins_cents::int b, total_cash_outs_cents::int c, adjustment_cents::int a, adjusted_cash_out_cents::int ac, net_result_cents::int n from finalized_player_results where session_id=$1', [sid]);
}
async function obligations(t, sid, where = '') {
  return t.sql(`select sender_id, recipient_id, amount_cents::int amt, payment_category cat, status, id from payment_obligations where session_id=$1 ${where} order by created_at`, [sid]);
}
function netFromObligations(obs, uid) {
  return obs.reduce((s, o) => s + (o.recipient_id === uid ? o.amt : 0) - (o.sender_id === uid ? o.amt : 0), 0);
}

// ---------------------------------------------------------------- Scenario A: direct settlement league session
test('Scenario A: league QR, approval admission, rebuys, discrepancy, direct settlement, two-party payment, stats', async () => {
  const t = await freshDb();
  const L = await league(t, 'owner', [], { admission: 'approval' });
  const p = {};
  for (const n of ['amy', 'ben', 'cal', 'dee']) {
    p[n] = await t.user(n);
    assert.equal(await t.rpc(p[n], 'join_league', L.token), 'pending');
    assert.equal(await t.rpc(p[n], 'join_league', L.token), 'pending'); // no duplicate requests
  }
  assert.equal((await t.sql(`select count(*)::int c from league_join_requests where status='pending'`))[0].c, 4);
  // pending applicant cannot read the league dashboard
  assert.match(await t.rpcErr(p.amy, 'get_league_dashboard', L.id, null, null, null), /not found/);
  const m = await t.rpc(L.owner, 'get_league_members', L.id);
  for (const r of m.requests) await t.rpc(L.owner, 'resolve_league_request', r.id, true);
  assert.equal((await t.rpc(p.amy, 'get_league_invite', L.token)).my_status, 'member');

  const { sid } = await openSession(t, L.owner, { leagueId: L.id });
  for (const n in p) assert.equal(await t.rpc(p[n], 'join_session', sid, null), 'participant');
  // A: 50 + rebuy 20 = 70 -> 140 ; B: 50 -> 70 ; C: 50 -> 10 ; D: 50 -> 0  => B=220 C=220-? compute
  await buyIn(t, L.owner, p.amy, sid, 5000); await buyIn(t, L.owner, p.amy, sid, 2000);
  await buyIn(t, L.owner, p.ben, sid, 5000); await buyIn(t, L.owner, p.cal, sid, 5000); await buyIn(t, L.owner, p.dee, sid, 5000);
  const ent = await t.sql(`select entry_type from financial_entries where session_id=$1 order by submitted_at`, [sid]);
  assert.deepEqual(ent.map(e => e.entry_type), ['buy_in', 'rebuy', 'buy_in', 'buy_in', 'buy_in']);
  await cashOut(t, L.owner, p.amy, sid, 14000); await cashOut(t, L.owner, p.ben, sid, 7000);
  await cashOut(t, L.owner, p.cal, sid, 1000); await cashOut(t, L.owner, p.dee, sid, 75); // total out 22075, in 22000 -> D = -75
  // all players cashed out -> automatic Closing
  assert.equal((await t.sql('select status, close_reason from sessions where id=$1', [sid]))[0].close_reason, 'all_cashed_out');
  const rec = await finalize(t, L.owner, sid);
  assert.equal(Number(rec.discrepancy_cents), -75);
  const res = await results(t, sid);
  assert.equal(res.reduce((s, r) => s + r.n, 0), 0);
  assert.equal(res.reduce((s, r) => s + r.a, 0), -75);
  for (const r of res) assert.ok([-18, -19].includes(r.a)); // 75/4 = 18 r 3
  const dee = res.find(r => r.user_id === p.dee);
  assert.equal(dee.c, 75);
  const obs = await obligations(t, sid);
  assert.ok(obs.length <= 3);
  for (const r of res) assert.equal(netFromObligations(obs, r.user_id), r.n);

  // two-party confirmation
  const o = obs[0];
  assert.match(await t.rpcErr(o.sender_id, 'confirm_payment_received', o.id), /recipient/);
  assert.equal(await t.rpc(o.sender_id, 'mark_payment_sent', o.id), 'marked_sent');
  assert.equal(await t.rpc(o.recipient_id, 'confirm_payment_received', o.id), 'confirmed_received');

  // personal stats
  const st = await t.rpc(p.amy, 'get_my_stats', null, 'lifetime', null, null);
  const amy = res.find(r => r.user_id === p.amy);
  assert.equal(Number(st.net_cents), amy.n); assert.equal(Number(st.sessions), 1); assert.equal(Number(st.wins), 1);
  // locks released at finalization
  assert.equal((await t.sql('select count(*)::int c from active_session_locks'))[0].c, 0);
  // League owner cannot see unrelated private payments
  const ownerView = await t.as(L.owner, 'select count(*)::int c from payment_obligations');
  assert.equal(ownerView[0].c, 0);
});

// ---------------------------------------------------------------- Scenario B: banker
test('Scenario B: banker mode, upfront funding, playing banker, payouts = adjusted cash-out, no self-payment', async () => {
  const t = await freshDb();
  const L = await league(t, 'bank', ['p1', 'p2', 'p3']);
  const { p1, p2, p3 } = L.members;
  const { sid } = await openSession(t, L.owner, { leagueId: L.id, mode: 'banker' });
  assert.equal((await t.sql('select banker_id from sessions where id=$1', [sid]))[0].banker_id, L.owner);
  const ver = await t.user('verif'); // banker plays: independent verifier needed
  await t.rpc(L.owner, 'join_session', sid, null);
  for (const u of [p1, p2, p3]) await t.rpc(u, 'join_session', sid, null);
  await t.rpc(L.owner, 'add_session_verifier', sid, p3);

  // buy-in cannot be verified before banker confirms receipt
  const r = await t.rpc(p1, 'submit_entry', sid, 'buy_in', 5000, t.key());
  let e = await pendingEntry(t, p1, sid);
  assert.match(await t.rpcErr(L.owner, 'verify_entry', e.id, e.version, true, null), /confirm receipt/);
  const [up] = await t.sql('select id from payment_obligations where financial_entry_id=$1', [r.entry_id]);
  await t.rpc(p1, 'mark_payment_sent', up.id);
  await t.rpc(L.owner, 'confirm_payment_received', up.id);
  assert.equal(await t.rpc(L.owner, 'verify_entry', e.id, e.version, true, null), 'verified');

  await buyIn(t, L.owner, p2, sid, 5000, { banker: L.owner });
  await buyIn(t, L.owner, p3, sid, 5000, { banker: L.owner });
  await buyIn(t, L.owner, p2, sid, 2500, { banker: L.owner }); // rebuy
  // banker buys in: no self obligation, must be verified by someone else
  await t.rpc(L.owner, 'submit_entry', sid, 'buy_in', 5000, t.key());
  e = await pendingEntry(t, L.owner, sid);
  assert.match(await t.rpcErr(L.owner, 'verify_entry', e.id, e.version, true, null), /own entry/);
  assert.match(await t.rpcErr(p1, 'verify_entry', e.id, e.version, true, null), /Not permitted/);
  assert.equal(await t.rpc(p3, 'verify_entry', e.id, e.version, true, null), 'verified'); // designated verifier
  // designated verifier cannot verify ordinary players or see their entries
  assert.equal((await t.as(p3, 'select count(*)::int c from financial_entries where session_participant_id in (select id from session_participants where user_id=$1)', [p1]))[0].c, 0);

  // banker-mode correction: p1 actually took $60 -> funding correction obligation $10
  e = (await t.sql(`select e.id, e.version from financial_entries e join session_participants p on p.id=e.session_participant_id where p.user_id=$1 and e.session_id=$2`, [p1, sid]))[0];
  const cid = await t.rpc(L.owner, 'propose_correction', e.id, e.version, 6000, 'Extra $10 in chips');
  assert.match(await t.rpcErr(L.owner, 'resolve_correction', cid, true), /not found/);
  assert.equal(await t.rpc(p1, 'resolve_correction', cid, true), 'approved');
  const [fc] = await t.sql(`select id, amount_cents::int amt, sender_id from payment_obligations where payment_category='banker_funding_correction'`);
  assert.equal(fc.amt, 1000); assert.equal(fc.sender_id, p1);

  await cashOut(t, L.owner, p1, sid, 9000);
  await cashOut(t, L.owner, p2, sid, 2000);
  await cashOut(t, L.owner, p3, sid, 5000);
  await t.rpc(L.owner, 'submit_entry', sid, 'cash_out', 6000, t.key());
  e = await pendingEntry(t, L.owner, sid);
  await t.rpc(p3, 'verify_entry', e.id, e.version, true, null);
  // in = 6000+7500+5000+5000 = 23500 ; out = 9000+2000+5000+6000 = 22000 ; D = +1500 over 4 = 375 each
  const g = await t.rpc(L.owner, 'generate_reconciliation', sid);
  assert.equal(g.ok, false); // unconfirmed funding correction blocks
  assert.match(JSON.stringify(g.blockers), /funding correction/);
  await t.rpc(p1, 'mark_payment_sent', fc.id); await t.rpc(L.owner, 'confirm_payment_received', fc.id);
  await finalize(t, L.owner, sid);
  const res = await results(t, sid);
  assert.equal(res.reduce((s, r) => s + r.n, 0), 0);
  for (const r of res) assert.equal(r.a, 375);
  const fin = await obligations(t, sid, `and payment_category in ('banker_cash_out','banker_shortfall')`);
  assert.equal(fin.filter(o => o.sender_id === o.recipient_id).length, 0);
  assert.equal(fin.filter(o => o.recipient_id === L.owner || (o.sender_id === L.owner && o.recipient_id === L.owner)).length, 0);
  for (const r of res.filter(r => r.user_id !== L.owner)) {
    const payout = fin.filter(o => o.recipient_id === r.user_id).reduce((s, o) => s + o.amt, 0) - fin.filter(o => o.sender_id === r.user_id).reduce((s, o) => s + o.amt, 0);
    assert.equal(payout, r.ac); // adjusted cash-out, not net profit
  }
  assert.equal(fin.find(o => o.recipient_id === p1).amt, 9375);
  // banker net: received upfront 6000+7500+5000 = 18500, pays 9375+2375+5375 = 17125 -> banker result +1375 = 6000+375-5000
  assert.equal(res.find(r => r.user_id === L.owner).n, 1375);
});

test('Banker mode: non-playing banker and negative adjusted cash-out becomes a shortfall owed to the banker', async () => {
  const t = await freshDb();
  const host = await t.user('host'); const a = await t.user('aa'); const b = await t.user('bb');
  const { sid, token } = await openSession(t, host, { type: 'standalone', mode: 'banker' });
  await t.rpc(a, 'join_session', null, token); await t.rpc(b, 'join_session', null, token);
  await buyIn(t, host, a, sid, 1000, { banker: host }); await buyIn(t, host, b, sid, 1000, { banker: host });
  await cashOut(t, host, a, sid, 2100); await cashOut(t, host, b, sid, 0); // D = -100 -> -50 each; b adjusted cash-out = -50
  await finalize(t, host, sid);
  const res = await results(t, sid);
  assert.equal(res.find(r => r.user_id === b).ac, -50);
  const fin = await obligations(t, sid, `and payment_category in ('banker_cash_out','banker_shortfall')`);
  assert.deepEqual(fin.map(o => [o.cat, o.amt]).sort(), [['banker_cash_out', 2050], ['banker_shortfall', 50]].sort());
  assert.equal(fin.find(o => o.cat === 'banker_shortfall').sender_id, b);
  // standalone: no personal analytics
  assert.equal(Number((await t.rpc(a, 'get_my_stats', null, 'lifetime', null, null)).sessions), 0);
});

// ---------------------------------------------------------------- reconciliation math
test('Reconciliation: uneven split ($6.25 over 2), one-cent, balanced; random remainder persisted per version', async () => {
  const t = await freshDb();
  const host = await t.user('h'); const a = await t.user('xa'); const b = await t.user('xb');
  const { sid, token } = await openSession(t, host, { type: 'standalone' });
  for (const u of [a, b]) await t.rpc(u, 'join_session', null, token);
  await buyIn(t, host, a, sid, 10000); await buyIn(t, host, b, sid, 10000);
  await cashOut(t, host, a, sid, 12000); await cashOut(t, host, b, sid, 7375); // D = 625
  const g1 = await t.rpc(host, 'generate_reconciliation', sid);
  const g2 = await t.rpc(host, 'generate_reconciliation', sid);
  assert.equal(g1.reconciliation.id, g2.reconciliation.id); // not re-randomized on refresh
  assert.deepEqual(g1.reconciliation.players.map(p => Number(p.adjustment_cents)).sort(), [312, 313]);
  // correction makes the preview stale -> finalize with old id rejected
  const e = (await t.sql(`select e.id, e.version from financial_entries e join session_participants p on p.id=e.session_participant_id where p.user_id=$1 and entry_type='cash_out'`, [b]))[0];
  const cid = await t.rpc(host, 'propose_correction', e.id, e.version, 7400, 'Miscounted a quarter');
  assert.match(await t.rpcErr(host, 'finalize_session', sid, g1.reconciliation.id), /Corrections awaiting/);
  await t.rpc(b, 'resolve_correction', cid, true); // 7375 -> 7400 : D = 600
  assert.match(await t.rpcErr(host, 'finalize_session', sid, g1.reconciliation.id), /reconciliation first|out of date/);
  const g3 = await t.rpc(host, 'generate_reconciliation', sid);
  assert.notEqual(g3.reconciliation.id, g1.reconciliation.id);
  assert.deepEqual(g3.reconciliation.players.map(p => Number(p.adjustment_cents)), [300, 300]);
  await t.rpc(host, 'finalize_session', sid, g3.reconciliation.id);
  // duplicate finalization is idempotent: no duplicate results/obligations
  const again = await t.rpc(host, 'finalize_session', sid, g3.reconciliation.id);
  assert.equal(again.already_finalized, true);
  assert.equal((await results(t, sid)).length, 2);
  assert.equal((await obligations(t, sid)).length, 1);
  // audit history keeps original
  assert.equal((await t.sql('select original_amount_cents::int o, effective_amount_cents::int e from financial_entries where id=$1', [e.id]))[0].o, 7375);
});

test('Property: randomized sessions always reconcile to zero and settle exactly (direct and banker)', async () => {
  const t = await freshDb();
  const rnd = (n) => Math.floor(Math.random() * n);
  for (let iter = 0; iter < 12; iter++) {
    const mode = iter % 2 ? 'banker' : 'direct';
    const host = await t.user('host' + iter);
    const n = 2 + rnd(6);
    const players = []; for (let i = 0; i < n; i++) players.push(await t.user(`r${iter}x${i}`));
    const hostPlays = iter % 3 === 0;
    const { sid, token } = await openSession(t, host, { type: 'standalone', mode });
    const verifier = players[0];
    for (const u of players) await t.rpc(u, 'join_session', null, token);
    if (hostPlays) { await t.rpc(host, 'join_session', null, token); await t.rpc(host, 'add_session_verifier', sid, verifier); }
    const all = hostPlays ? [...players, host] : players;
    for (const u of all) {
      const buys = 1 + rnd(3);
      for (let k = 0; k < buys; k++) await buyIn(t, u === host ? verifier : host, u, sid, 25 * (1 + rnd(800)), { banker: mode === 'banker' ? host : null });
    }
    for (const u of all) await cashOut(t, u === host ? verifier : host, u, sid, 25 * rnd(1600));
    await finalize(t, host, sid);
    const res = await results(t, sid);
    assert.equal(res.length, all.length);
    assert.equal(res.reduce((s, r) => s + r.n, 0), 0, 'sum of results must be zero');
    const B = res.reduce((s, r) => s + r.b, 0);
    assert.equal(res.reduce((s, r) => s + r.ac, 0), B);
    const as = res.map(r => r.a); assert.ok(Math.max(...as) - Math.min(...as) <= 1);
    const obs = await obligations(t, sid, `and payment_category not in ('banker_upfront_buy_in')`);
    for (const o of obs) { assert.ok(o.amt > 0); assert.notEqual(o.sender_id, o.recipient_id); }
    if (mode === 'direct') { for (const r of res) assert.equal(netFromObligations(obs, r.user_id), r.n); assert.ok(obs.length <= Math.max(0, res.filter(r => r.n !== 0).length - 1)); }
    else for (const r of res.filter(r => r.user_id !== host)) assert.equal(netFromObligations(obs, r.user_id), r.ac);
  }
});

test('Validation: invalid amounts, 1000x cap, zero cash-out allowed, idempotent submission, identical rebuys allowed', async () => {
  const t = await freshDb();
  const host = await t.user('vh'); const a = await t.user('va');
  const { sid, token } = await openSession(t, host, { type: 'standalone' });
  await t.rpc(a, 'join_session', null, token);
  for (const bad of [0, -2500, 1010, 100000025]) assert.ok(await t.rpcErr(a, 'submit_entry', sid, 'buy_in', bad, t.key()));
  const k = t.key();
  const r1 = await t.rpc(a, 'submit_entry', sid, 'buy_in', 2000, k);
  const r2 = await t.rpc(a, 'submit_entry', sid, 'buy_in', 2000, k);
  assert.equal(r1.entry_id, r2.entry_id); assert.equal(r2.duplicate, true);
  const r3 = await t.rpc(a, 'submit_entry', sid, 'buy_in', 2000, t.key()); // legitimate identical second buy-in
  assert.notEqual(r3.entry_id, r1.entry_id);
  for (const id of [r1.entry_id, r3.entry_id]) {
    const [e] = await t.sql('select version from financial_entries where id=$1', [id]);
    await t.rpc(host, 'verify_entry', id, e.version, true, null);
  }
  assert.match(await t.rpcErr(a, 'submit_entry', sid, 'cash_out', 4000 * 1000 + 25, t.key()), /1,000x/);
  await t.rpc(a, 'submit_entry', sid, 'cash_out', 0, t.key());
  // stale verification is rejected
  const e = await pendingEntry(t, a, sid);
  assert.match(await t.rpcErr(host, 'verify_entry', e.id, e.version + 1, true, null), /changed/);
  // rejection requires reason; then resubmit
  assert.match(await t.rpcErr(host, 'verify_entry', e.id, e.version, false, ''), /reason/);
  await t.rpc(host, 'verify_entry', e.id, e.version, false, 'Recount chips');
  assert.equal((await t.rpc(a, 'get_my_active_session')).state, 'cashout_rejected');
});

// ---------------------------------------------------------------- Scenario C: privacy
test('Scenario C: two-level financial privacy, exclusion, small-group suppression, retroactive opt-out', async () => {
  const t = await freshDb();
  const L = await league(t, 'po', ['s1', 's2', 's3']);
  const { s1, s2, s3 } = L.members;
  const play = async (outs) => {
    const { sid } = await openSession(t, L.owner, { leagueId: L.id });
    for (const u of [s1, s2, s3]) { await t.rpc(u, 'join_session', sid, null); await buyIn(t, L.owner, u, sid, 1000); }
    for (const [u, c] of outs) await cashOut(t, L.owner, u, sid, c);
    await finalize(t, L.owner, sid);
    return sid;
  };
  await play([[s1, 2000], [s2, 500], [s3, 500]]);
  let d = await t.rpc(s2, 'get_league_dashboard', L.id, 'lifetime', null, null);
  assert.equal(d.financial, null); // league sharing disabled by default
  assert.match(await t.rpcErr(s2, 'set_league_financial_sharing', L.id, true), /owner or a moderator/);
  await t.rpc(L.owner, 'set_league_financial_sharing', L.id, true);
  await t.rpc(s1, 'set_my_league_sharing', L.id, true);
  await t.rpc(s2, 'set_my_league_sharing', L.id, true);
  // s3 private: exactly one hidden participant -> session withheld (otherwise s3 = -(s1+s2))
  d = await t.rpc(s2, 'get_league_dashboard', L.id, 'lifetime', null, null);
  assert.equal(d.financial.winners.length, 0); assert.equal(Number(d.financial.withheld_sessions), 1);
  assert.ok(!JSON.stringify(d.financial).includes(s3));
  // owner (not sharing) + s3 hidden in a game where owner also plays -> 2 hidden -> shown
  const { sid } = await openSession(t, L.owner, { leagueId: L.id });
  const v = await t.user('ind'); // non-member cannot verify; owner plays so use s1 as designated verifier
  for (const u of [s1, s2, s3, L.owner]) await t.rpc(u, 'join_session', sid, null);
  await t.rpc(L.owner, 'add_session_verifier', sid, s1);
  for (const u of [s1, s2, s3]) await buyIn(t, L.owner, u, sid, 1000);
  await buyIn(t, s1, L.owner, sid, 1000);
  await cashOut(t, L.owner, s1, sid, 3000); await cashOut(t, L.owner, s2, sid, 0); await cashOut(t, L.owner, s3, sid, 500); await cashOut(t, s1, L.owner, sid, 500);
  await finalize(t, L.owner, sid);
  d = await t.rpc(s2, 'get_league_dashboard', L.id, 'last', null, null);
  assert.deepEqual(d.financial.winners.map(w => w.user_id), [s1]);
  assert.deepEqual(d.financial.losers.map(w => w.user_id), [s2]);
  assert.ok(!JSON.stringify(d.financial).includes(s3) && !JSON.stringify(d.financial).includes(L.owner));
  // non-consenting player's raw results are not readable directly either
  assert.equal((await t.as(s2, 'select count(*)::int c from finalized_player_results where user_id <> $1', [s2]))[0].c, 0);
  // retroactive opt-out
  await t.rpc(s1, 'set_my_league_sharing', L.id, false);
  d = await t.rpc(s2, 'get_league_dashboard', L.id, 'lifetime', null, null);
  assert.ok(!JSON.stringify(d.financial).includes(s1));
  // own stats unaffected
  assert.equal(Number((await t.rpc(s1, 'get_my_stats', L.id, 'lifetime', null, null)).sessions), 2);
});

test('Live-session privacy: players cannot read others\' live entries; league owner cannot read entries of a session he does not administer', async () => {
  const t = await freshDb();
  const L = await league(t, 'lo', ['mod', 'pa', 'pb']);
  await t.rpc(L.owner, 'set_member_role', L.id, L.members.mod, 'moderator');
  const { sid } = await openSession(t, L.members.mod, { leagueId: L.id });
  for (const u of [L.members.pa, L.members.pb]) await t.rpc(u, 'join_session', sid, null);
  await buyIn(t, L.members.mod, L.members.pa, sid, 4000);
  await t.rpc(L.members.pb, 'submit_entry', sid, 'buy_in', 1000, t.key());
  assert.equal((await t.as(L.members.pb, 'select count(*)::int c from financial_entries'))[0].c, 1);
  assert.equal((await t.as(L.owner, 'select count(*)::int c from financial_entries'))[0].c, 0);
  const v = await t.rpc(L.members.pb, 'get_session_view', sid);
  assert.equal(v.admin, undefined);
  assert.ok(!JSON.stringify(v).includes('4000'));
  // moderator rights do not span leagues
  const L2 = await league(t, 'other', []);
  assert.match(await t.rpcErr(L.members.mod, 'create_session', 'league', L2.id, 'x', 'auto', 'direct'), /owners and moderators/);
  // member cannot self-promote; moderator cannot transfer ownership
  assert.match(await t.rpcErr(L.members.pa, 'set_member_role', L.id, L.members.pa, 'moderator'), /Only the owner/);
  assert.match(await t.rpcErr(L.members.mod, 'offer_league_ownership', L.id, L.members.mod), /Only the owner/);
  // nonmember cannot read league
  const out = await t.user('outsider');
  assert.equal((await t.as(out, 'select count(*)::int c from leagues'))[0].c, 0);
  assert.equal((await t.as(out, 'select count(*)::int c from profiles'))[0].c, 1);
  // direct writes are denied
  await assert.rejects(t.as(L.members.pa, `update financial_entries set verification_status='verified'`), /permission denied/);
  await assert.rejects(t.as(L.members.pa, `insert into active_session_locks(user_id, session_id) values ($1,$2)`, [out, sid]), /permission denied/);
  await assert.rejects(t.as(L.members.pa, `update league_memberships set role='owner'`), /permission denied/);
});

// ---------------------------------------------------------------- Scenario D: one active game
test('Scenario D: one-game-per-account for players and hosts', async () => {
  const t = await freshDb();
  const hA = await t.user('hosta'); const hB = await t.user('hostb'); const p = await t.user('player');
  const A = await openSession(t, hA, { type: 'standalone' });
  const B = await openSession(t, hB, { type: 'standalone' });
  await t.rpc(p, 'join_session', null, A.token);
  assert.match(await t.rpcErr(p, 'join_session', null, B.token), /Already in an active game/);
  assert.equal((await t.rpc(p, 'get_my_active_session')).session_id, A.sid);
  await buyIn(t, hA, p, A.sid, 2000);
  await t.rpc(p, 'submit_entry', A.sid, 'cash_out', 2500, t.key());
  assert.match(await t.rpcErr(p, 'join_session', null, B.token), /Already in an active game/);
  const e = await pendingEntry(t, p, A.sid);
  await t.rpc(hA, 'verify_entry', e.id, e.version, true, null);
  assert.equal(await t.rpc(p, 'join_session', null, B.token), 'participant');
  // host stays occupied even though session A closed automatically
  assert.equal((await t.sql('select status from sessions where id=$1', [A.sid]))[0].status, 'closing');
  assert.match(await t.rpcErr(hA, 'create_session', 'standalone', null, 'x', 'auto', 'direct'), /already in an active game/i);
  assert.match(await t.rpcErr(hA, 'join_session', null, B.token), /Already in an active game/);
  await finalize(t, hA, A.sid);
  assert.equal(await t.rpc(hA, 'join_session', null, B.token), 'participant');
  // a player who has cashed out may rejoin the same session; new interval, one participant record
  const C = await openSession(t, await t.user('hostc'), { type: 'standalone' });
});

test('Rejoin same session creates a new interval under one participant; concurrent admission yields at most one lock', async () => {
  const t = await freshDb();
  const h = await t.user('rh'); const p = await t.user('rp'); const q = await t.user('rq');
  const S = await openSession(t, h, { type: 'standalone' });
  await t.rpc(p, 'join_session', null, S.token); await t.rpc(q, 'join_session', null, S.token);
  await buyIn(t, h, q, S.sid, 1000); // keep session open
  await buyIn(t, h, p, S.sid, 1000); await cashOut(t, h, p, S.sid, 500);
  assert.equal((await t.rpc(p, 'get_my_active_session')), null);
  await buyIn(t, h, p, S.sid, 1000); await cashOut(t, h, p, S.sid, 3000);
  assert.equal((await t.sql('select count(*)::int c from session_participants where user_id=$1', [p]))[0].c, 1);
  assert.equal((await t.sql('select count(*)::int c from playing_intervals i join session_participants s on s.id=i.session_participant_id where s.user_id=$1', [p]))[0].c, 2);
  await cashOut(t, h, q, S.sid, 0);
  await finalize(t, h, S.sid);
  const r = (await results(t, S.sid)).find(x => x.user_id === p);
  assert.equal(r.b, 2000); assert.equal(r.c, 3500);
  // concurrency: unique lock row; second acquisition for another session fails
  const X = await openSession(t, await t.user('hx'), { type: 'standalone' });
  const Y = await openSession(t, await t.user('hy'), { type: 'standalone' });
  const z = await t.user('zz');
  const results2 = await Promise.allSettled([t.rpc(z, 'join_session', null, X.token), t.rpc(z, 'join_session', null, Y.token)]);
  assert.equal(results2.filter(x => x.status === 'fulfilled').length, 1);
});

// ---------------------------------------------------------------- Scenario E: permanent locking
test('Scenario E: finalized records are immutable even for privileged code paths', async () => {
  const t = await freshDb();
  const h = await t.user('eh'); const a = await t.user('ea'); const b = await t.user('eb');
  const S = await openSession(t, h, { type: 'standalone' });
  for (const u of [a, b]) await t.rpc(u, 'join_session', null, S.token);
  await buyIn(t, h, a, S.sid, 1000); await buyIn(t, h, b, S.sid, 1000);
  await cashOut(t, h, a, S.sid, 1500); await cashOut(t, h, b, S.sid, 500);
  await finalize(t, h, S.sid);
  const [e] = await t.sql('select id, version from financial_entries where session_id=$1 limit 1', [S.sid]);
  assert.match(await t.rpcErr(h, 'propose_correction', e.id, e.version, 2000, 'too late'), /locked/);
  assert.match(await t.rpcErr(h, 'end_session', S.sid), /not open/);
  assert.match(await t.rpcErr(h, 'cancel_session', S.sid), /no longer be cancelled/);
  assert.match(await t.rpcErr(h, 'generate_reconciliation', S.sid), /locked|End the session/);
  // even the database owner (definer functions) is blocked by triggers
  await assert.rejects(t.sql(`update financial_entries set effective_amount_cents=0 where session_id=$1`, [S.sid]), /permanently locked/);
  await assert.rejects(t.sql(`update finalized_player_results set net_result_cents=0`), /immutable/);
  await assert.rejects(t.sql(`delete from finalized_player_results`), /immutable/);
  await assert.rejects(t.sql(`update sessions set settlement_mode='banker' where id=$1`, [S.sid]), /permanently locked/);
  await assert.rejects(t.sql(`update payment_obligations set amount_cents=1`), /immutable/);
  await assert.rejects(t.as(a, `update finalized_player_results set net_result_cents=0`), /permission denied/);
  // payment status updates still work
  const [o] = await obligations(t, S.sid);
  assert.equal(await t.rpc(o.sender_id, 'mark_payment_sent', o.id), 'marked_sent');
  assert.equal(await t.rpc(o.recipient_id, 'confirm_payment_received', o.id), 'confirmed_received');
});

test('Settlement mode locked at publication; cancellation rules; missing cash-out never assumed', async () => {
  const t = await freshDb();
  const h = await t.user('ch'); const a = await t.user('ca');
  const sid = await t.rpc(h, 'create_session', 'standalone', null, 'Draft', 'auto', 'direct');
  assert.match(await t.rpcErr(h, 'publish_session', sid, 'banker'), /confirm the settlement mode/);
  await t.rpc(h, 'update_draft_session', sid, 'Draft', 'auto', 'banker');
  const pub = await t.rpc(h, 'publish_session', sid, 'banker');
  assert.match(await t.rpcErr(h, 'update_draft_session', sid, 'X', 'auto', 'direct'), /Only drafts/);
  await t.rpc(a, 'join_session', null, pub.invite_token);
  const r = await t.rpc(a, 'submit_entry', sid, 'buy_in', 1000, t.key());
  const [o] = await t.sql('select id from payment_obligations where financial_entry_id=$1', [r.entry_id]);
  await t.rpc(a, 'mark_payment_sent', o.id);
  assert.match(await t.rpcErr(h, 'cancel_session', sid), /upfront payment/);
  await t.rpc(h, 'confirm_payment_received', o.id);
  const e = await pendingEntry(t, a, sid);
  await t.rpc(h, 'verify_entry', e.id, e.version, true, null);
  assert.match(await t.rpcErr(h, 'cancel_session', sid), /cannot be cancelled/);
  await t.rpc(h, 'end_session', sid);
  const g = await t.rpc(h, 'generate_reconciliation', sid);
  assert.equal(g.ok, false); assert.match(g.blockers.join(), /Missing verified cash-out: Ca/);
  // host proposes the missing cash-out; player must confirm
  const pid = (await t.sql('select id from session_participants where user_id=$1', [a]))[0].id;
  const eid = await t.rpc(h, 'propose_cash_out_for_player', pid, 800, t.key());
  assert.equal((await t.rpc(a, 'get_my_active_session')).state, 'correction_required');
  assert.equal((await t.rpc(h, 'generate_reconciliation', sid)).ok, false);
  await t.rpc(a, 'respond_proposed_cash_out', eid, true);
  await finalize(t, h, sid);
  // valid cancellation of an empty session releases the lock
  const S2 = await openSession(t, h, { type: 'standalone' });
  await t.rpc(h, 'cancel_session', S2.sid);
  assert.equal((await t.sql('select count(*)::int c from active_session_locks where user_id=$1', [h]))[0].c, 0);
});

test('Deadline closes session server-side, extension recorded, statuses and durations', async () => {
  const t = await freshDb();
  const h = await t.user('dh'); const a = await t.user('da');
  const S = await openSession(t, h, { type: 'standalone' });
  await t.rpc(a, 'join_session', null, S.token);
  await buyIn(t, h, a, S.sid, 1000);
  const before = (await t.sql('select scheduled_close_at from sessions where id=$1', [S.sid]))[0].scheduled_close_at;
  await t.rpc(h, 'extend_session', S.sid);
  const after = (await t.sql('select scheduled_close_at from sessions where id=$1', [S.sid]))[0].scheduled_close_at;
  assert.equal(after - before, 2 * 3600 * 1000);
  await t.sql(`update sessions set scheduled_close_at = now() - interval '1 minute' where id=$1`, [S.sid]);
  assert.equal(await t.sql('select public.process_due_sessions() n').then(r => r[0].n), 1);
  assert.equal((await t.sql('select status from sessions where id=$1', [S.sid]))[0].status, 'closing');
  assert.equal((await t.rpc(a, 'get_my_active_session')).state, 'cashout_required');
  assert.match(await t.rpcErr(a, 'submit_entry', S.sid, 'buy_in', 1000, t.key()), /closed/);
  const notes = await t.as(a, `select notification_type from notifications`);
  assert.ok(notes.some(n => n.notification_type === 'cash_out_required'));
  // scheduler reruns do not duplicate notifications
  await t.sql('select public.process_due_sessions()');
  const notes2 = await t.as(a, `select notification_type from notifications`);
  assert.equal(notes2.filter(n => n.notification_type === 'cash_out_required').length, 1);
});

// ---------------------------------------------------------------- payments & reliability
test('Payments: dispute, review window not reset, overdue failure, late recovery, new player, appeals with independent reviewer', async () => {
  const t = await freshDb();
  const L = await league(t, 'ro', ['debtor', 'cred', 'mod']);
  await t.rpc(L.owner, 'set_member_role', L.id, L.members.mod, 'moderator');
  const { debtor, cred } = L.members;
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const { sid } = await openSession(t, L.owner, { leagueId: L.id });
    for (const u of [debtor, cred]) { await t.rpc(u, 'join_session', sid, null); await buyIn(t, L.owner, u, sid, 1000); }
    await cashOut(t, L.owner, debtor, sid, 0); await cashOut(t, L.owner, cred, sid, 2000);
    await finalize(t, L.owner, sid);
    ids.push((await obligations(t, sid))[0].id);
  }
  let rel = await t.rpc(debtor, 'get_my_reliability_details');
  assert.equal(rel.new_player, true); assert.equal(Number(rel.evaluated), 0); assert.equal(rel.score, null);
  // payment 0: marked sent, disputed, sent again: first_marked_sent_at not reset
  await t.rpc(debtor, 'mark_payment_sent', ids[0]);
  const first = (await t.sql('select first_marked_sent_at from payment_obligations where id=$1', [ids[0]]))[0].first_marked_sent_at;
  await t.rpc(cred, 'report_payment_not_received', ids[0], 'Nothing in Venmo');
  assert.equal(await t.rpc(debtor, 'mark_payment_sent', ids[0]), 'marked_sent');
  assert.equal((await t.sql('select first_marked_sent_at from payment_obligations where id=$1', [ids[0]]))[0].first_marked_sent_at.getTime(), first.getTime());
  // contacts visible to sender only
  await t.as(cred, `insert into user_payment_details(user_id, provider, payment_identifier) values ($1,'venmo','@cred')`, [cred]);
  assert.equal((await t.rpc(debtor, 'get_payment', ids[1])).recipient_contacts[0].identifier, '@cred');
  assert.equal((await t.rpc(cred, 'get_payment', ids[1])).recipient_contacts.length, 0);
  assert.equal((await t.as(debtor, 'select count(*)::int c from user_payment_details'))[0].c, 0);
  // age everything past deadlines (test fixture only)
  await t.db.exec(`set session_replication_role = replica; update payment_obligations set due_at = now() - interval '2 days', first_marked_sent_at = case when first_marked_sent_at is null then null else now() - interval '2 days' end; set session_replication_role = origin;`);
  for (const i of [1, 2]) await t.rpc(cred, 'confirm_payment_received', ids[i]); // late but confirmed -> success
  rel = await t.rpc(debtor, 'get_my_reliability_details');
  assert.equal(Number(rel.evaluated), 5); assert.equal(Number(rel.successful), 2); assert.equal(rel.score, 40);
  // appeal: reviewer must be independent (owner/mod not party)
  const ap = await t.rpc(debtor, 'submit_reliability_appeal', ids[3], 'received_not_confirmed', 'Paid in cash');
  const [a] = await t.sql('select reviewer_id, status from reliability_appeals where id=$1', [ap]);
  assert.equal(a.reviewer_id, L.owner); assert.equal(a.status, 'under_review');
  assert.match(await t.rpcErr(debtor, 'resolve_reliability_appeal', ap, 'approved_exclusion', 'self'), /not found/);
  assert.match(await t.rpcErr(L.owner, 'resolve_reliability_appeal', ap, 'resolved_by_parties', 'parties agree'), /not confirmed/);
  await t.rpc(L.owner, 'resolve_reliability_appeal', ap, 'approved_exclusion', 'Both confirmed cash in person');
  rel = await t.rpc(debtor, 'get_my_reliability_details');
  assert.equal(Number(rel.evaluated), 4); assert.equal(rel.score, null); // back under 5 -> New Player
  assert.equal((await t.sql('select status from payment_obligations where id=$1', [ids[3]]))[0].status, 'outstanding'); // not marked received
  assert.ok((await t.sql(`select count(*)::int c from audit_logs where action='case_accessed' or entity_type='reliability_appeal'`))[0].c >= 1);
  // card visible to league co-members only
  const out = await t.user('stranger');
  assert.match(await t.rpcErr(out, 'get_player_card', debtor), /not found/);
  assert.equal((await t.rpc(cred, 'get_player_card', debtor)).reliability.unresolved_outgoing, 3);
});

test('Scenario F: standalone session counts for payments/reliability but not poker analytics', async () => {
  const t = await freshDb();
  const L = await league(t, 'fo', ['fa']);
  const S = await openSession(t, L.owner, { type: 'standalone' });
  await t.rpc(L.members.fa, 'join_session', null, S.token);
  await buyIn(t, L.owner, L.members.fa, S.sid, 1000);
  await cashOut(t, L.owner, L.members.fa, S.sid, 400);
  await finalize(t, L.owner, S.sid);
  const st = await t.rpc(L.members.fa, 'get_my_stats', null, 'lifetime', null, null);
  assert.equal(Number(st.sessions), 0); assert.equal(Number(st.net_cents), 0);
  const pays = await t.rpc(L.members.fa, 'list_payments', null, null, null, null, true, null, null, 25, 0);
  assert.equal(Number(pays.total), 0); // single player, zero result after adjustment -> no obligations
  assert.equal((await results(t, S.sid))[0].n, 0);
});

test('Ownership: five-league limit, transfer requires acceptance, owner cannot leave, archive', async () => {
  const t = await freshDb();
  const o = await t.user('own'); const m = await t.user('mem');
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(await t.rpc(o, 'create_league', 'L' + i, 'red'));
  assert.match(await t.rpcErr(o, 'create_league', 'L6', 'red'), /at most 5/);
  const [{ invite_token }] = await t.sql('select invite_token from leagues where id=$1', [ids[0]]);
  await t.rpc(o, 'update_league', ids[0], null, null, 'auto');
  await t.rpc(m, 'join_league', invite_token);
  assert.match(await t.rpcErr(o, 'leave_league', ids[0]), /Transfer ownership/);
  const tr = await t.rpc(o, 'offer_league_ownership', ids[0], m);
  await t.rpc(m, 'respond_league_ownership', tr, true);
  assert.equal((await t.sql('select owner_id from leagues where id=$1', [ids[0]]))[0].owner_id, m);
  assert.equal((await t.sql(`select count(*)::int c from league_memberships where league_id=$1 and role='owner'`, [ids[0]]))[0].c, 1);
  await t.rpc(o, 'create_league', 'L6', 'red'); // slot freed
  await t.rpc(m, 'archive_league', ids[0]);
  assert.match(await t.rpcErr(m, 'create_session', 'league', ids[0], 'x', 'auto', 'direct'), /archived/);
  // ban blocks QR rejoin
  const L = ids[1]; const [{ invite_token: tk }] = await t.sql('select invite_token from leagues where id=$1', [L]);
  await t.rpc(o, 'update_league', L, null, null, 'auto');
  const b = await t.user('banned'); await t.rpc(b, 'join_league', tk);
  await t.rpc(o, 'remove_member', L, b, true);
  assert.match(await t.rpcErr(b, 'join_league', tk), /cannot join/);
});

test('League join code: permanent 6 digits, unique, resolves to the invite flow, rate limited, admission still applies', async () => {
  const t = await freshDb();
  const o = await t.user('own');
  const a = await t.rpc(o, 'create_league', 'A', 'red'); const b = await t.rpc(o, 'create_league', 'B', 'blue');
  const [{ invite_code: ca, invite_token: ta }] = await t.sql('select invite_code, invite_token from leagues where id=$1', [a]);
  const [{ invite_code: cb }] = await t.sql('select invite_code from leagues where id=$1', [b]);
  assert.match(ca, /^[0-9]{6}$/); assert.notEqual(ca, cb);
  // permanent: unchanged by settings changes
  await t.rpc(o, 'update_league', a, 'A2', 'gold', 'auto');
  assert.equal((await t.sql('select invite_code from leagues where id=$1', [a]))[0].invite_code, ca);
  // visible to members through the dashboard
  assert.equal((await t.rpc(o, 'get_league_dashboard', a, null, null, null)).league.invite_code, ca);
  const m = await t.user('mem');
  assert.equal(await t.rpc(m, 'resolve_league_code', ca.slice(0, 3) + ' ' + ca.slice(3)), ta);   // spaces allowed
  assert.equal(await t.rpc(m, 'resolve_league_code', '12345'), null);                            // malformed
  assert.equal(await t.rpc(m, 'join_league', ta), 'member');                                      // auto-admission still goes through the invite flow
  // rate limit: 10 misses per hour, hits do not count
  const x = await t.user('guesser');
  const wrong = ca === '000000' ? '000001' : '000000';
  for (let i = 0; i < 10; i++) assert.equal(await t.rpc(x, 'resolve_league_code', wrong), null);
  assert.match(await t.rpcErr(x, 'resolve_league_code', ca), /Too many incorrect codes/);
  // clients cannot read or write the miss log, or change a code
  await assert.rejects(t.as(x, 'select * from app_private.league_code_misses'), /permission denied/);
  await assert.rejects(t.as(o, `update leagues set invite_code='111111' where id=$1`, [a]), /permission denied/);
});

test('League join code: owner changes it once, must be unique, old code stops working, only owner', async () => {
  const t = await freshDb();
  const o = await t.user('own'); const o2 = await t.user('own2'); const m = await t.user('mem');
  const a = await t.rpc(o, 'create_league', 'A', 'red'); const b = await t.rpc(o2, 'create_league', 'B', 'blue');
  const [{ invite_code: ca, invite_token: ta }] = await t.sql('select invite_code, invite_token from leagues where id=$1', [a]);
  const [{ invite_code: cb }] = await t.sql('select invite_code from leagues where id=$1', [b]);
  await t.rpc(m, 'join_league', ta);
  assert.match(await t.rpcErr(m, 'change_league_code', a, '246810'), /Only the league owner/);
  assert.match(await t.rpcErr(o, 'change_league_code', a, '12345'), /exactly 6 digits/);
  assert.match(await t.rpcErr(o, 'change_league_code', a, ca), /already your current/);
  assert.equal(await t.rpc(o, 'change_league_code', a, cb), 'taken');          // another league's code
  assert.equal((await t.sql('select invite_code from leagues where id=$1', [a]))[0].invite_code, ca);   // failed attempt did not use the one change
  assert.equal(await t.rpc(o, 'get_league_dashboard', a, null, null, null).then(d => d.league.invite_code_changed), false);
  const fresh = ca === '135790' || cb === '135790' ? '246801' : '135790';
  assert.equal(await t.rpc(o, 'change_league_code', a, fresh.slice(0, 3) + ' ' + fresh.slice(3)), 'changed');
  assert.equal(await t.rpc(m, 'resolve_league_code', ca), null);                // old code dead
  assert.equal(await t.rpc(m, 'resolve_league_code', fresh), ta);               // new code works
  assert.equal(await t.rpc(o, 'get_league_dashboard', a, null, null, null).then(d => d.league.invite_code_changed), true);
  assert.match(await t.rpcErr(o, 'change_league_code', a, '999999'), /already been changed once/);   // one time only
  assert.equal((await t.sql(`select count(*)::int c from audit_logs where action='join_code_changed'`))[0].c, 1);
  // a second league cannot take a code that is in use, even by direct attempt on the unique constraint
  assert.equal(await t.rpc(o2, 'change_league_code', b, fresh), 'taken');
  await assert.rejects(t.as(o, `update leagues set invite_code_changed_at=null where id=$1`, [a]), /permission denied/);
});
