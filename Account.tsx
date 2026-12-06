import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, X } from 'lucide-react';
import { supabase, rpc, useAction, useRpc, queryClient } from '../lib/supabase';
import { useAuth } from '../lib/auth';
import { duration } from '../lib/money';
import { Badge, Button, Card, ConfirmButton, Empty, ErrorBox, Input, Money, PageTitle, Section, Select, Spinner, Stat } from '../components/ui';
import { CumulativeChart } from '../components/Charts';
import { PeriodFilter, periodArgs, type Period } from '../components/PeriodFilter';
import { Reliability, RELIABILITY_NOTE } from '../components/Brand';

export function Account() {
  const { data: home } = useRpc<any>('get_home');
  const { data: st } = useRpc<any>('get_my_stats', { p_league: null, p_period: 'lifetime', p_from: null, p_to: null });
  const { data: rel } = useRpc<any>('get_my_reliability_details');
  if (!home) return <Spinner />;
  return (
    <div className="space-y-6">
      <PageTitle title={home.profile.display_name} sub={`@${home.profile.username}`} />
      <Section title="Poker results" action={<span className="text-xs text-muted">Private · league sessions only</span>}>
        <div className="grid grid-cols-2 gap-2">
          <Stat label="Lifetime P&L" value={st ? <Money cents={st.net_cents} signed /> : '…'} />
          <Stat label="Win rate" value={st?.win_rate == null ? '—' : `${st.win_rate}%`} sub={st ? `${st.sessions} sessions` : undefined} />
        </div>
        <Link to="/account/stats" className="block"><Button variant="secondary" className="w-full">See all stats</Button></Link>
      </Section>
      <Section title="Payment reliability">
        <Card className="space-y-2"><Reliability r={rel} />{rel && <div className="text-xs text-muted">{rel.unresolved_outgoing} unresolved outgoing · {rel.awaiting} awaiting confirmation window</div>}
          <p className="text-xs text-muted">{RELIABILITY_NOTE}</p><Link to="/account/reliability" className="text-sm underline">Details</Link></Card>
      </Section>
      <div className="divide-y divide-line rounded-2xl border border-line bg-card">
        {[['/account/profile', 'Profile'], ['/account/payment-contacts', 'Payment contacts'], ['/account/privacy', 'League privacy'], ['/account/security', 'Account security'], ['/leagues', 'League memberships'], ['/legal', 'Terms & privacy']].map(([to, label]) => (
          <Link key={to} to={to} className="flex items-center justify-between p-4 text-sm font-medium">{label}<ChevronRight className="h-4 w-4 text-muted" /></Link>))}
      </div>
      <Button variant="ghost" className="w-full" onClick={async () => { await supabase.auth.signOut(); queryClient.clear(); }}>Sign out</Button>
      <p className="text-center text-xs text-muted">Signing out does not remove you from an active game.</p>
    </div>
  );
}

export function StatsPage() {
  const [league, setLeague] = useState('');
  const [period, setPeriod] = useState<Period>({ period: 'lifetime' });
  const { data: leagues } = useRpc<any[]>('list_my_leagues');
  const { data: s, isLoading, error } = useRpc<any>('get_my_stats', { p_league: league || null, ...periodArgs(period) });
  return (
    <div className="space-y-5">
      <PageTitle title="Your statistics" sub="Private. Finalized league sessions only — standalone games are excluded." />
      <Select value={league} onChange={setLeague} options={[{ value: '', label: 'All leagues' }, ...(leagues ?? []).map(l => ({ value: l.id, label: l.name }))]} />
      <PeriodFilter value={period} onChange={setPeriod} />
      {isLoading ? <Spinner /> : error ? <ErrorBox error={error} /> : Number(s.sessions) === 0 ? <Empty title="No finalized league sessions in this period" /> : (<>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <Stat label="Net P&L" value={<Money cents={s.net_cents} signed />} />
          <Stat label="P&L per hour" value={s.pnl_per_hour_cents === null ? '—' : <Money cents={s.pnl_per_hour_cents} signed />} />
          <Stat label="Hours played" value={duration(Number(s.seconds))} />
          <Stat label="Sessions" value={s.sessions} />
          <Stat label="Win rate" value={`${s.win_rate}%`} sub={`${s.wins} winning sessions`} />
          <Stat label="Avg per session" value={<Money cents={s.avg_cents} signed />} />
          <Stat label="Largest win" value={s.largest_win_cents === null ? '—' : <Money cents={s.largest_win_cents} signed />} />
          <Stat label="Largest loss" value={s.largest_loss_cents === null ? '—' : <Money cents={s.largest_loss_cents} signed />} />
          <Stat label="Total buy-ins" value={<Money cents={s.total_buy_ins_cents} />} />
        </div>
        <Card><div className="mb-2 text-sm font-semibold">Cumulative P&L</div>{period.period !== 'lifetime' && <div className="mb-2 text-xs text-muted">Starts at $0.00 for the selected period.</div>}<CumulativeChart data={s.series} /></Card>
        {!league && s.by_league.length > 0 && <Section title="By league">{s.by_league.map((l: any) => (
          <Card key={l.league_id} className="flex items-center justify-between"><div><div className="font-medium">{l.name}</div><div className="text-xs text-muted">{l.sessions} sessions · {duration(Number(l.seconds))}</div></div><Money cents={l.net_cents} signed className="font-semibold" /></Card>))}</Section>}
      </>)}
    </div>
  );
}

export function ReliabilityPage() {
  const { data, isLoading, error } = useRpc<any>('get_my_reliability_details');
  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox error={error} />;
  return (
    <div className="space-y-4">
      <PageTitle title="Payment reliability" sub={<Reliability r={data} />} />
      <div className="grid grid-cols-3 gap-2"><Stat label="Successful" value={data.successful} /><Stat label="Unsuccessful" value={data.failed} /><Stat label="Not yet evaluated" value={data.awaiting} /></div>
      <p className="text-xs text-muted">Score = successful ÷ evaluated outgoing payments (rolling 12 months; unresolved overdue obligations always count). Obligations get 24 hours after creation, plus 24 hours after your first "I paid", before they can count as unsuccessful. {RELIABILITY_NOTE}</p>
      <div className="space-y-2">{data.obligations.map((o: any) => (
        <Link key={o.id} to={`/payments/${o.id}`} className="flex items-center justify-between rounded-2xl border border-line bg-card p-3 text-sm">
          <div><div>To {o.counterparty_name} · <Money cents={o.amount_cents} /></div><div className="text-xs text-muted">{o.session_name} · {new Date(o.created_at).toLocaleDateString()}</div></div>
          <Badge tone={o.evaluation === 'successful' ? 'pos' : o.evaluation === 'unsuccessful' ? 'neg' : 'muted'}>{o.evaluation.replace(/_/g, ' ')}</Badge></Link>))}</div>
    </div>
  );
}

export function ProfileSettings() {
  const { data: home } = useRpc<any>('get_home');
  const [u, setU] = useState(''); const [d, setD] = useState('');
  const save = useAction<any>('update_profile');
  useEffect(() => { if (home) { setU(home.profile.username); setD(home.profile.display_name); } }, [home]);
  return (
    <div className="space-y-4">
      <PageTitle title="Profile" />
      <Input label="Username" value={u} maxLength={20} onChange={e => setU(e.target.value.trim())} />
      <Input label="Display name" value={d} maxLength={40} onChange={e => setD(e.target.value)} />
      <ErrorBox error={save.error} />{save.isSuccess && <p className="text-sm text-pos">Saved.</p>}
      <Button loading={save.isPending} onClick={() => save.mutate({ p_username: u, p_display_name: d })}>Save</Button>
      <p className="text-xs text-muted">Changing names never affects your history, memberships or obligations.</p>
    </div>
  );
}

export function PaymentContacts() {
  const { session } = useAuth();
  const [rows, setRows] = useState<any[] | null>(null);
  const [provider, setProvider] = useState('venmo'); const [ident, setIdent] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const load = () => supabase.from('user_payment_details').select('provider,payment_identifier').then(({ data, error }) => error ? setErr(error) : setRows(data));
  useEffect(() => { load(); }, []);
  return (
    <div className="space-y-4">
      <PageTitle title="Payment contacts" sub="Shown only to a player who owes you, while that payment is unresolved." />
      <p className="text-xs text-muted">Contact identifiers only. Never enter passwords, bank or card numbers.</p>
      <ErrorBox error={err} />
      {rows === null ? <Spinner /> : rows.map(r => (
        <Card key={r.provider} className="flex items-center justify-between"><div><div className="text-xs capitalize text-muted">{r.provider}</div><div className="font-medium">{r.payment_identifier}</div></div>
          <button aria-label="Remove" className="p-2 text-muted" onClick={async () => { await supabase.from('user_payment_details').delete().eq('provider', r.provider); load(); }}><X className="h-4 w-4" /></button></Card>))}
      <div className="grid grid-cols-3 gap-2">
        <Select value={provider} onChange={setProvider} options={[['venmo', 'Venmo'], ['zelle', 'Zelle'], ['cashapp', 'Cash App'], ['paypal', 'PayPal'], ['other', 'Other']].map(([value, label]) => ({ value, label }))} />
        <div className="col-span-2"><Input aria-label="Identifier" placeholder="@username, email or phone" maxLength={80} value={ident} onChange={e => setIdent(e.target.value)} /></div>
      </div>
      <Button disabled={!ident.trim()} onClick={async () => {
        setErr(null);
        const { error } = await supabase.from('user_payment_details').upsert({ user_id: session!.user.id, provider, payment_identifier: ident.trim(), updated_at: new Date().toISOString() });
        if (error) setErr(error); else { setIdent(''); load(); } }}>Save contact</Button>
    </div>
  );
}

export function PrivacySettings() {
  const { data, isLoading } = useRpc<any[]>('list_my_leagues');
  const set = useAction<any>('set_my_league_sharing');
  return (
    <div className="space-y-4">
      <PageTitle title="League privacy" sub="Your results appear in a league's shared charts only if both you and the league enable sharing." />
      <ErrorBox error={set.error} />
      {isLoading ? <Spinner /> : data!.length === 0 ? <Empty title="No leagues" /> : data!.map(l => (
        <Card key={l.id}><label className="flex items-center justify-between gap-3"><span className="font-medium">{l.name}</span>
          <input type="checkbox" className="h-5 w-5 accent-[#DC2626]" checked={l.my_sharing} onChange={e => set.mutate({ p_league: l.id, p_enabled: e.target.checked })} /></label></Card>))}
      <p className="text-xs text-muted">Turning sharing off removes your results from shared history immediately. Payments are never shared.</p>
    </div>
  );
}

export function SecuritySettings() {
  const { session } = useAuth();
  const [pw, setPw] = useState(''); const [email, setEmail] = useState('');
  const [msg, setMsg] = useState(''); const [err, setErr] = useState<unknown>(null);
  return (
    <div className="space-y-6">
      <PageTitle title="Account security" sub={session?.user.email} />
      <ErrorBox error={err} />{msg && <p className="text-sm text-pos">{msg}</p>}
      <Section title="Change password">
        <Input type="password" autoComplete="new-password" value={pw} onChange={e => setPw(e.target.value)} placeholder="New password (8+ characters)" />
        <Button variant="secondary" disabled={pw.length < 8} onClick={async () => { const { error } = await supabase.auth.updateUser({ password: pw }); error ? setErr(error.message) : (setMsg('Password changed.'), setPw('')); }}>Update password</Button>
      </Section>
      <Section title="Change email">
        <Input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="New email" />
        <Button variant="secondary" disabled={!email} onClick={async () => { const { error } = await supabase.auth.updateUser({ email }); error ? setErr(error.message) : setMsg('Check both inboxes to confirm the change.'); }}>Change email</Button>
      </Section>
      <Section title="Delete account">
        <ConfirmButton variant="danger" label="Request account deletion" title="Delete your account?" confirmLabel="Request deletion" confirmVariant="danger"
          body={<p>Your profile is anonymized and payment contacts removed. Finalized results and payment obligations involving others are retained under a restricted identity. You must not own an active league or be in an active game.</p>}
          onConfirm={async () => { await rpc('request_account_deletion'); await supabase.auth.signOut(); }} />
      </Section>
    </div>
  );
}

export function Notifications() {
  const { data, isLoading, error, refetch } = useRpc<any[]>('list_notifications');
  useEffect(() => { rpc('mark_notifications_read', { p_ids: null }).then(() => queryClient.invalidateQueries({ queryKey: ['get_home'] })).catch(() => {}); }, []);
  return (
    <div className="space-y-3">
      <PageTitle title="Notifications" />
      {isLoading ? <Spinner /> : error ? <ErrorBox error={error} /> : data!.length === 0 ? <Empty title="You're all caught up" /> : data!.map(n => (
        <div key={n.id} className={`flex gap-2 rounded-2xl border p-3.5 ${n.read_at ? 'border-line bg-card' : 'border-muted/40 bg-card'}`}>
          <Link to={n.route ?? '/home'} className="min-w-0 flex-1"><div className="text-sm font-semibold">{n.title}</div><div className="text-sm text-muted">{n.message}</div><div className="mt-1 text-xs text-muted">{new Date(n.created_at).toLocaleString()}</div></Link>
          <button aria-label="Dismiss" className="self-start rounded-lg p-1.5 text-muted hover:bg-line" onClick={async () => { await rpc('dismiss_notification', { p_id: n.id }); refetch(); }}><X className="h-4 w-4" /></button>
        </div>))}
      <p className="text-xs text-muted">Dismissing a notification doesn't complete its task — required actions stay on your Home screen.</p>
    </div>
  );
}
