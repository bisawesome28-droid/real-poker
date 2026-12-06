import { useState } from 'react';
import { appUrl } from '../lib/url';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { QRCodeSVG } from 'qrcode.react';
import { ArrowDown, ArrowUp, ChevronRight, Copy, QrCode, Settings, Users } from 'lucide-react';
import { rpc, useAction, useRpc } from '../lib/supabase';
import { duration, LEAGUE_COLORS } from '../lib/money';
import { Badge, Button, Card, ConfirmButton, Dialog, Empty, ErrorBox, Input, LeagueIcon, LinkButton, Money, PageTitle, Section, Segmented, Select, Spinner, Stat } from '../components/ui';
import { MultiLine, RankBars, SimpleBars } from '../components/Charts';
import { useAuth } from '../lib/auth';
import { PeriodFilter, periodArgs, type Period } from '../components/PeriodFilter';
import { Reliability, RELIABILITY_NOTE } from '../components/Brand';
import { LeagueRow } from './Home';

export function LeaguesList() {
  const { data, isLoading, error } = useRpc<any[]>('list_my_leagues');
  return (
    <div>
      <PageTitle title="Leagues" action={<LinkButton to="/leagues/new">New league</LinkButton>} />
      {isLoading ? <Spinner /> : error ? <ErrorBox error={error} /> : data!.length === 0
        ? <Empty title="No leagues yet">Scan a league QR code from your host, or create your own.<div className="mt-4 flex justify-center gap-2"><LinkButton to="/leagues/join" variant="secondary">Join with link</LinkButton><LinkButton to="/leagues/new">Create</LinkButton></div></Empty>
        : <div className="space-y-2">{data!.map(l => <LeagueRow key={l.id} l={l} />)}<LinkButton to="/leagues/join" variant="ghost" className="w-full">Join another league</LinkButton></div>}
    </div>
  );
}

export function ColorPicker({ value, onChange }: { value: string; onChange: (c: string) => void }) {
  return (
    <div className="grid grid-cols-8 gap-2" role="radiogroup" aria-label="League color">
      {Object.entries(LEAGUE_COLORS).map(([k, c]) => (
        <button key={k} type="button" role="radio" aria-checked={value === k} aria-label={k} onClick={() => onChange(k)}
          className={`aspect-square rounded-xl border-2 ${value === k ? 'border-fg' : 'border-transparent'}`} style={{ background: c }} />
      ))}
    </div>
  );
}

export function CreateLeague() {
  const [name, setName] = useState(''); const [color, setColor] = useState('red');
  const create = useAction<{ p_name: string; p_color: string }, string>('create_league');
  const nav = useNavigate();
  return (
    <div className="space-y-5">
      <PageTitle title="Create a league" sub="A permanent group with history and stats. You can own up to 5." />
      <Input label="League name" maxLength={30} value={name} onChange={e => setName(e.target.value)} placeholder="Thursday Night Poker" />
      <div className="space-y-2"><span className="text-sm font-medium">Accent color</span><ColorPicker value={color} onChange={setColor} /></div>
      <div className="flex items-center gap-3 rounded-2xl border border-line bg-card p-3"><LeagueIcon name={name || 'League'} color={color} /><span className="font-semibold">{name || 'League name'}</span></div>
      <ErrorBox error={create.error} />
      <Button className="w-full" loading={create.isPending} disabled={!name.trim()}
        onClick={() => create.mutate({ p_name: name, p_color: color }, { onSuccess: id => nav(`/leagues/${id}`, { replace: true }) })}>Create league</Button>
      <p className="text-xs text-muted">New members need your approval by default. You can switch to auto-join in settings.</p>
    </div>
  );
}

function tokenFrom(input: string) { const m = input.match(/invite\/league\/([a-f0-9]{32,})/i); return m ? m[1] : input.trim(); }

export function JoinLeague() {
  const [v, setV] = useState(''); const [code, setCode] = useState(''); const nav = useNavigate();
  const resolve = useAction<{ p_code: string }, string | null>('resolve_league_code');
  const [miss, setMiss] = useState(false);
  return (
    <div className="space-y-4">
      <PageTitle title="Join a league" sub="Enter the 6-digit league code, scan the QR code with your phone camera, or paste the invitation link." />
      <Input label="League code" inputMode="numeric" autoComplete="off" maxLength={7} value={code} placeholder="123 456"
        onChange={e => { setMiss(false); setCode(e.target.value.replace(/[^\d ]/g, '')); }} />
      <ErrorBox error={resolve.error} />
      {miss && <p className="text-sm text-neg">No league has that code. Check the digits and try again.</p>}
      <Button className="w-full" loading={resolve.isPending} disabled={code.replace(/\s/g, '').length !== 6}
        onClick={() => resolve.mutate({ p_code: code }, { onSuccess: t => (t ? nav(`/invite/league/${t}`) : setMiss(true)) })}>Find league</Button>
      <div className="text-center text-xs text-muted">or</div>
      <Input label="Invitation link" value={v} onChange={e => setV(e.target.value)} placeholder="https://…/invite/league/…" />
      <Button className="w-full" disabled={!v.trim()} onClick={() => nav(`/invite/league/${tokenFrom(v)}`)}>Continue</Button>
    </div>
  );
}

export function LeagueInvite() {
  const { token = '' } = useParams();
  const { data, isLoading, error } = useRpc<any>('get_league_invite', { p_token: token });
  const join = useAction<{ p_token: string }, string>('join_league');
  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox error={error} />;
  if (data.my_status === 'member') return <Navigate to={`/leagues/${data.league_id}`} replace />;
  return (
    <Card className="space-y-4 text-center">
      <div className="flex justify-center"><LeagueIcon name={data.name} color={data.accent_color} size={64} /></div>
      <div><h1 className="text-xl font-bold">{data.name}</h1><div className="text-sm text-muted">{data.member_count} members · {data.admission_mode === 'auto' ? 'Instant join' : 'Host approval required'}</div></div>
      {data.status !== 'active' ? <p className="text-muted">This league is archived.</p>
        : data.my_status === 'banned' ? <p className="text-neg">You can't join this league.</p>
        : data.my_status === 'pending' || join.data === 'pending' ? <p className="text-warn">Request sent. You'll be notified when an owner or moderator responds.</p>
        : <><ErrorBox error={join.error} /><Button className="w-full" loading={join.isPending} onClick={() => join.mutate({ p_token: token })}>{data.admission_mode === 'auto' ? 'Join league' : 'Request to join'}</Button></>}
    </Card>
  );
}

const MODULE_LABELS: Record<string, string> = {
  biggest_winners: 'Biggest winners', biggest_losers: 'Biggest losers', cumulative_pnl: 'Cumulative P&L', session_frequency: 'Session frequency',
  most_hours: 'Most hours played', attendance_trends: 'Attendance trends', most_sessions: 'Most sessions attended', total_league_hours: 'Total league hours',
  avg_session_duration: 'Average session duration', payment_reliability: 'Payment reliability (current)', outstanding_payments: 'Outstanding payments (current)', membership_growth: 'Membership growth',
};
const FIN = ['biggest_winners', 'biggest_losers', 'cumulative_pnl'];

export function LeagueDashboard() {
  const { id = '' } = useParams();
  const [period, setPeriod] = useState<Period | null>(null);
  const { data: d, isLoading, error } = useRpc<any>('get_league_dashboard', { p_league: id, ...(period ? periodArgs(period) : { p_period: null, p_from: null, p_to: null }) });
  const [qr, setQr] = useState(false);
  const join = useAction<{ p_session: string; p_token: null }, string>('join_session');
  const nav = useNavigate();
  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox error={error} />;
  const L = d.league; const isAdmin = ['owner', 'moderator'].includes(d.my_role);
  const link = appUrl(`/invite/league/${L.invite_token}`);
  const fin = d.financial;
  const modules = (d.settings.modules as any[]).filter(m => m.enabled);
  const sessions: any[] = d.sessions;
  const byMonth = Object.entries(sessions.reduce((a: any, s) => { const k = new Date(s.at).toLocaleDateString(undefined, { month: 'short', year: 'numeric' }); a[k] = (a[k] ?? 0) + 1; return a; }, {})).map(([label, value]) => ({ label, value: value as number }));
  const totalSecs = sessions.reduce((a, s) => a + s.seconds, 0);

  const render = (key: string) => {
    if (FIN.includes(key) && !fin) return null;
    switch (key) {
      case 'biggest_winners': return fin.winners.length ? <RankBars data={fin.winners} valueKey="net_cents" money /> : <Empty title="No sharing winners in this period" />;
      case 'biggest_losers': return fin.losers.length ? <RankBars data={fin.losers} valueKey="net_cents" money /> : <Empty title="No sharing results in this period" />;
      case 'cumulative_pnl': return fin.cumulative.length ? <MultiLine series={fin.cumulative} /> : <Empty title="No shared results yet" />;
      case 'session_frequency': return byMonth.length ? <SimpleBars data={byMonth} label="Sessions" /> : <Empty title="No finalized sessions" />;
      case 'attendance_trends': return sessions.length ? <SimpleBars data={sessions.map(s => ({ label: new Date(s.at).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' }), value: s.players }))} label="Players" /> : <Empty title="No finalized sessions" />;
      case 'most_hours': return d.activity.most_hours.length ? <RankBars data={d.activity.most_hours.map((x: any) => ({ ...x, hours: Math.round(x.seconds / 360) / 10 }))} valueKey="hours" /> : <Empty title="No data" />;
      case 'most_sessions': return d.activity.most_sessions.length ? <RankBars data={d.activity.most_sessions} valueKey="sessions" /> : <Empty title="No data" />;
      case 'total_league_hours': return <div className="text-2xl font-semibold tabular">{duration(totalSecs)}<div className="text-xs font-normal text-muted">Sum of session durations (not player-hours)</div></div>;
      case 'avg_session_duration': return <div className="text-2xl font-semibold tabular">{sessions.length ? duration(Math.round(totalSecs / sessions.length)) : '—'}</div>;
      case 'payment_reliability': return <div className="space-y-2">{d.reliability.map((r: any) => <div key={r.display_name} className="flex justify-between text-sm"><span>{r.display_name}</span><Reliability r={r.reliability} /></div>)}<p className="text-xs text-muted">{RELIABILITY_NOTE}</p></div>;
      case 'outstanding_payments': return <div className="space-y-1">{d.reliability.map((r: any) => <div key={r.display_name} className="flex justify-between text-sm"><span>{r.display_name}</span><span className="tabular text-muted">{r.reliability.unresolved_outgoing} unresolved</span></div>)}</div>;
      case 'membership_growth': return d.membership_growth.length ? <SimpleBars data={d.membership_growth.map((g: any) => ({ label: new Date(g.at).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' }), value: Number(g.members) }))} label="Members" /> : <Empty title="No data" />;
    }
    return null;
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <LeagueIcon name={L.name} color={L.accent_color} size={52} />
        <div className="min-w-0 flex-1"><h1 className="truncate text-2xl font-bold">{L.name}</h1><div className="text-sm text-muted">{L.member_count} members · you are {d.my_role}{L.status === 'archived' && ' · archived'}</div></div>
        <button aria-label="League QR code" onClick={() => setQr(true)} className="rounded-xl border border-line p-2.5"><QrCode className="h-5 w-5" /></button>
      </div>
      <div className="grid grid-cols-3 gap-2">
        <LinkButton to={`/leagues/${id}/members`} variant="secondary"><Users className="h-4 w-4" />Members</LinkButton>
        <LinkButton to={`/leagues/${id}/sessions`} variant="secondary">History</LinkButton>
        <LinkButton to={`/leagues/${id}/settings`} variant="secondary"><Settings className="h-4 w-4" />Settings</LinkButton>
      </div>

      <Section title="Live sessions" action={isAdmin && L.status === 'active' && <Link to={`/play?create=league&league=${id}`} className="text-sm font-semibold text-brand">New session</Link>}>
        {d.active_sessions.length === 0 ? <p className="text-sm text-muted">No game running.</p> : d.active_sessions.map((s: any) => (
          <Card key={s.id} className="flex items-center gap-3">
            <div className="min-w-0 flex-1"><div className="font-semibold">{s.name}</div><div className="text-xs text-muted">Host {s.host_name} · {s.player_count} players · {s.status} · {s.admission_mode === 'auto' ? 'auto join' : 'approval'}</div></div>
            {s.joined ? <LinkButton to={`/session/${s.id}`}>Return</LinkButton>
              : s.status === 'open' ? <Button loading={join.isPending} onClick={() => join.mutate({ p_session: s.id, p_token: null }, { onSuccess: r => r === 'participant' && nav(`/session/${s.id}`) })}>Join</Button> : null}
          </Card>))}
        <ErrorBox error={join.error} />{join.data === 'pending' && <p className="text-sm text-warn">Request sent to the host.</p>}
      </Section>

      <Section title="Your results here" action={<span className="text-xs text-muted">Private to you</span>}>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label="P&L" value={<Money cents={d.me.net_cents} signed />} /><Stat label="Sessions" value={d.me.sessions} />
          <Stat label="Hours" value={duration(d.me.seconds)} /><Stat label="Win rate" value={d.me.win_rate === null ? '—' : `${d.me.win_rate}%`} />
        </div>
      </Section>

      <Section title="League stats">
        <PeriodFilter value={period ?? { period: d.period }} onChange={setPeriod} />
        {!fin ? <p className="text-sm text-muted">Shared financial charts are off for this league{isAdmin ? ' — turn them on in Settings.' : '.'}</p>
          : <p className="text-xs text-muted">Financial statistics include only players who have enabled sharing ({fin.sharing_players}).{Number(fin.withheld_sessions) > 0 && ` ${fin.withheld_sessions} session(s) withheld because a single non-sharing result could be calculated.`}{!d.my_sharing && ' You are not sharing.'}</p>}
        <div className="space-y-3">
          {modules.map(m => { const c = render(m.key); return c && <Card key={m.key}><div className="mb-3 text-sm font-semibold">{MODULE_LABELS[m.key]}</div>{c}</Card>; })}
        </div>
      </Section>

      <Dialog open={qr} onClose={() => setQr(false)} title="League invitation">
        <div className="flex flex-col items-center gap-4">
          <div className="rounded-2xl bg-white p-4"><QRCodeSVG value={link} size={220} /></div>
          <div className="text-center">
            <div className="text-xs font-medium uppercase tracking-wide text-muted">Or enter this code</div>
            <div data-testid="invite-code" className="tabular text-4xl font-bold tracking-[0.2em]">{L.invite_code.slice(0, 3)} {L.invite_code.slice(3)}</div>
          </div>
          <code data-testid="invite-link" className="max-w-full break-all text-center text-xs text-muted">{link}</code>
          <p className="text-center text-sm text-muted">Permanent code for {L.name}. Scanning it never grants access by itself — {L.admission_mode === 'auto' ? 'verified accounts join instantly' : 'an owner or moderator approves each request'}.</p>
          <Button variant="secondary" className="w-full" onClick={() => navigator.clipboard?.writeText(link)}><Copy className="h-4 w-4" />Copy link</Button>
        </div>
      </Dialog>
    </div>
  );
}

export function LeagueMembers() {
  const { id = '' } = useParams();
  const { data, isLoading, error } = useRpc<any>('get_league_members', { p_league: id });
  const { data: dash } = useRpc<any>('get_league_dashboard', { p_league: id, p_period: 'last', p_from: null, p_to: null });
  const resolve = useAction<{ p_request: string; p_approve: boolean }>('resolve_league_request');
  const role = useAction<{ p_league: string; p_user: string; p_role: string }>('set_member_role');
  const unban = useAction<{ p_league: string; p_user: string }>('unban_member');
  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox error={error} />;
  const my = dash?.my_role; const admin = my === 'owner' || my === 'moderator';
  return (
    <div className="space-y-6">
      <PageTitle title="Members" sub={<Link to={`/leagues/${id}`} className="underline">Back to league</Link>} />
      <ErrorBox error={resolve.error || role.error || unban.error} />
      {admin && data.requests.length > 0 && (
        <Section title={`Requests (${data.requests.length})`}>
          {data.requests.map((r: any) => (
            <Card key={r.id} className="flex items-center gap-3">
              <div className="flex-1"><div className="font-medium">{r.display_name}</div><div className="text-xs text-muted">@{r.username}</div></div>
              <Button variant="secondary" onClick={() => resolve.mutate({ p_request: r.id, p_approve: false })}>Decline</Button>
              <Button onClick={() => resolve.mutate({ p_request: r.id, p_approve: true })}>Approve</Button>
            </Card>))}
        </Section>)}
      <Section title={`Members (${data.members.length})`}>
        <div className="divide-y divide-line rounded-2xl border border-line bg-card">
          {data.members.map((m: any) => (
            <div key={m.user_id} className="flex items-center gap-3 p-3">
              <div className="min-w-0 flex-1"><div className="truncate font-medium">{m.display_name}</div><div className="text-xs text-muted">@{m.username}</div></div>
              {m.role !== 'member' && <Badge tone={m.role === 'owner' ? 'brand' : 'muted'}>{m.role}</Badge>}
              {my === 'owner' && m.role !== 'owner' && <Button variant="ghost" className="text-xs" onClick={() => role.mutate({ p_league: id, p_user: m.user_id, p_role: m.role === 'moderator' ? 'member' : 'moderator' })}>{m.role === 'moderator' ? 'Remove mod' : 'Make mod'}</Button>}
              {admin && m.role !== 'owner' && (my === 'owner' || m.role === 'member') && <RemoveMember league={id} user={m.user_id} name={m.display_name} />}
            </div>))}
        </div>
      </Section>
      {admin && data.banned.length > 0 && (
        <Section title="Banned">
          {data.banned.map((b: any) => <Card key={b.user_id} className="flex items-center justify-between"><span>{b.display_name}</span><Button variant="secondary" onClick={() => unban.mutate({ p_league: id, p_user: b.user_id })}>Unban</Button></Card>)}
        </Section>)}
    </div>
  );
}

function RemoveMember({ league, user, name }: { league: string; user: string; name: string }) {
  const [ban, setBan] = useState(false);
  return <ConfirmButton variant="ghost" className="text-xs text-neg" label="Remove" title={`Remove ${name}?`} confirmLabel={ban ? 'Ban member' : 'Remove member'} confirmVariant="danger"
    body={<><p>Their historical results and payment obligations stay intact. They lose access to league information.</p>
      <label className="flex items-center gap-2 text-fg"><input type="checkbox" checked={ban} onChange={e => setBan(e.target.checked)} />Ban (prevents rejoining via the QR code)</label></>}
    onConfirm={() => rpc('remove_member', { p_league: league, p_user: user, p_ban: ban })} />;
}

export function LeagueSettings() {
  const { id = '' } = useParams();
  const { data: d, isLoading, error, refetch } = useRpc<any>('get_league_dashboard', { p_league: id, p_period: 'last', p_from: null, p_to: null });
  const { data: members } = useRpc<any>('get_league_members', { p_league: id });
  const [form, setForm] = useState<any>(null);
  const [mods, setMods] = useState<any[] | null>(null);
  const [period, setPeriod] = useState<string | null>(null);
  const [transferTo, setTransferTo] = useState('');
  const save = useAction<any>('update_league');
  const share = useAction<any>('set_league_financial_sharing');
  const mine = useAction<any>('set_my_league_sharing');
  const dash = useAction<any>('update_dashboard_settings');
  const offer = useAction<any>('offer_league_ownership');
  const respond = useAction<any>('respond_league_ownership');
  const codeChange = useAction<{ p_league: string; p_code: string }, string>('change_league_code');
  const [newCode, setNewCode] = useState(''); const [taken, setTaken] = useState(false); const [confirmCode, setConfirmCode] = useState(false);
  const nav = useNavigate();
  const { session } = useAuth();
  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox error={error} />;
  const L = d.league; const owner = d.my_role === 'owner'; const admin = owner || d.my_role === 'moderator';
  const f = form ?? { name: L.name, color: L.accent_color, admission: L.admission_mode };
  const ms = mods ?? d.settings.modules;
  const pt = members?.pending_transfer;
  const move = (i: number, dir: number) => { const n = [...ms]; const j = i + dir; if (j < 0 || j >= n.length) return; [n[i], n[j]] = [n[j], n[i]]; setMods(n); };
  return (
    <div className="space-y-7">
      <PageTitle title="League settings" sub={<Link to={`/leagues/${id}`} className="underline">{L.name}</Link>} />
      <ErrorBox error={save.error || share.error || mine.error || dash.error || offer.error || respond.error || codeChange.error} />

      {pt && pt.to_user === session?.user.id && (
        <Card className="space-y-3 border-warn/50"><div className="font-semibold">You've been offered ownership of {L.name}</div>
          <div className="flex gap-2"><Button variant="secondary" onClick={() => respond.mutate({ p_transfer: pt.id, p_accept: false })}>Decline</Button><Button onClick={() => respond.mutate({ p_transfer: pt.id, p_accept: true }, { onSuccess: () => refetch() })}>Accept ownership</Button></div></Card>)}

      <Section title="Your privacy in this league">
        <Card className="space-y-2">
          <label className="flex items-center justify-between gap-3"><span><div className="font-medium">Share my financial results</div><div className="text-xs text-muted">Only appears in league charts if the league also enables sharing. Controlled only by you; applies retroactively.</div></span>
            <input type="checkbox" className="h-5 w-5 accent-[#DC2626]" checked={!!d.my_sharing} onChange={e => mine.mutate({ p_league: id, p_enabled: e.target.checked })} /></label>
        </Card>
      </Section>

      {admin && <Section title="League financial sharing">
        <Card><label className="flex items-center justify-between gap-3"><span><div className="font-medium">Enable shared financial graphs</div><div className="text-xs text-muted">Leaderboards and P&L charts for members who opt in. Off by default.</div></span>
          <input type="checkbox" className="h-5 w-5 accent-[#DC2626]" checked={L.financial_sharing_enabled} onChange={e => share.mutate({ p_league: id, p_enabled: e.target.checked })} /></label></Card>
      </Section>}

      {owner && L.status === 'active' && <Section title="Join code">
        <Card className="space-y-3">
          <div className="text-center"><div className="tabular text-3xl font-bold tracking-[0.2em]">{L.invite_code.slice(0, 3)} {L.invite_code.slice(3)}</div></div>
          {L.invite_code_changed ? <p className="text-sm text-muted">You have already used your one change. This code is now permanent.</p> : <>
            <p className="text-sm text-muted">You can choose a different 6-digit code <b>one time only</b>. It must not be used by any other league. The old code stops working immediately.</p>
            <Input label="New code" inputMode="numeric" autoComplete="off" maxLength={7} value={newCode} placeholder="123 456"
              onChange={e => { setTaken(false); setConfirmCode(false); setNewCode(e.target.value.replace(/[^\d ]/g, '')); }} />
            {taken && <p className="text-sm text-neg">That code is already used by another league. Pick a different one.</p>}
            {!confirmCode
              ? <Button variant="secondary" className="w-full" disabled={newCode.replace(/\s/g, '').length !== 6} onClick={() => setConfirmCode(true)}>Change code</Button>
              : <div className="space-y-2"><p className="text-sm font-medium text-warn">Use {newCode.replace(/\s/g, '')} as your permanent code? You will not be able to change it again.</p>
                  <div className="flex gap-2"><Button variant="secondary" className="flex-1" onClick={() => setConfirmCode(false)}>Cancel</Button>
                    <Button className="flex-1" loading={codeChange.isPending} onClick={() => codeChange.mutate({ p_league: id, p_code: newCode }, { onSuccess: r => { setConfirmCode(false); if (r === 'taken') setTaken(true); else { setNewCode(''); refetch(); } } })}>Confirm</Button></div></div>}
          </>}
        </Card>
      </Section>}

      {owner && L.status === 'active' && <Section title="Branding & admission">
        <Input label="Name" maxLength={30} value={f.name} onChange={e => setForm({ ...f, name: e.target.value })} />
        <ColorPicker value={f.color} onChange={c => setForm({ ...f, color: c })} />
        <Segmented value={f.admission} onChange={(v: string) => setForm({ ...f, admission: v })} options={[{ value: 'approval', label: 'Host approval', hint: 'Owner/mods approve requests' }, { value: 'auto', label: 'Auto join', hint: 'Anyone with the QR joins' }]} />
        <Button loading={save.isPending} onClick={() => save.mutate({ p_league: id, p_name: f.name, p_color: f.color, p_admission: f.admission })}>Save</Button>
        <p className="text-xs text-muted">The league QR code never changes.</p>
      </Section>}

      {owner && <Section title="Dashboard modules">
        <div className="divide-y divide-line rounded-2xl border border-line bg-card">
          {ms.map((m: any, i: number) => (
            <div key={m.key} className="flex items-center gap-2 p-2.5">
              <input type="checkbox" className="h-5 w-5 accent-[#DC2626]" checked={m.enabled} onChange={e => setMods(ms.map((x: any) => x.key === m.key ? { ...x, enabled: e.target.checked } : x))} />
              <span className="flex-1 text-sm">{MODULE_LABELS[m.key]}</span>
              <button aria-label="Move up" className="p-2 text-muted" onClick={() => move(i, -1)}><ArrowUp className="h-4 w-4" /></button>
              <button aria-label="Move down" className="p-2 text-muted" onClick={() => move(i, 1)}><ArrowDown className="h-4 w-4" /></button>
            </div>))}
        </div>
        <Select label="Default period" value={period ?? d.settings.default_period} onChange={setPeriod} options={[['last', 'Most recent session'], ['week', 'Current week'], ['month', 'Current month'], ['year', 'Current year'], ['lifetime', 'Lifetime']].map(([value, label]) => ({ value, label }))} />
        <Button loading={dash.isPending} onClick={() => dash.mutate({ p_league: id, p_modules: ms, p_default_period: period ?? d.settings.default_period })}>Save dashboard</Button>
      </Section>}

      {owner && L.status === 'active' && <Section title="Ownership">
        <Select label="Transfer to" value={transferTo} onChange={setTransferTo} options={[{ value: '', label: 'Choose a member' }, ...(members?.members ?? []).filter((m: any) => m.role !== 'owner').map((m: any) => ({ value: m.user_id, label: m.display_name }))]} />
        <Button variant="secondary" disabled={!transferTo} onClick={() => offer.mutate({ p_league: id, p_to: transferTo })}>Offer ownership</Button>
        {offer.isSuccess && <p className="text-sm text-muted">Offer sent. Ownership moves when they accept.</p>}
        <div className="pt-4"><ConfirmButton variant="danger" label="Archive league" title="Archive this league?" confirmLabel="Archive" confirmVariant="danger"
          body={<p>No new sessions or members. All history, statistics and payment obligations are kept.</p>}
          onConfirm={async () => { await rpc('archive_league', { p_league: id }); refetch(); }} /></div>
      </Section>}

      {!owner && <ConfirmButton variant="danger" label="Leave league" title="Leave this league?" confirmLabel="Leave" confirmVariant="danger"
        body={<p>Your own results and payment history stay with you. You lose access to league information.</p>}
        onConfirm={async () => { await rpc('leave_league', { p_league: id }); nav('/leagues'); }} />}
    </div>
  );
}

export function LeagueSessions() {
  const { id = '' } = useParams();
  const [page, setPage] = useState(0);
  const { data, isLoading, error } = useRpc<any>('list_league_sessions', { p_league: id, p_limit: 20, p_offset: page * 20 });
  return (
    <div>
      <PageTitle title="Session history" sub={<Link to={`/leagues/${id}`} className="underline">Back to league</Link>} />
      {isLoading ? <Spinner /> : error ? <ErrorBox error={error} /> : data.items.length === 0 ? <Empty title="No completed sessions yet" /> : (
        <div className="space-y-2">
          {data.items.map((s: any) => (
            <Link key={s.id} to={`/session/${s.id}`} className="flex items-center gap-3 rounded-2xl border border-line bg-card p-3.5">
              <div className="min-w-0 flex-1"><div className="truncate font-medium">{s.name}</div><div className="text-xs text-muted">{new Date(s.at).toLocaleDateString()} · {s.status === 'finalized' ? `${s.players} players · ${duration(s.seconds)}` : 'cancelled'}</div></div>
              {s.my_net_cents !== null && <Money cents={s.my_net_cents} signed className="text-sm font-semibold" />}
              <ChevronRight className="h-4 w-4 text-muted" />
            </Link>))}
          <div className="flex justify-between pt-2"><Button variant="ghost" disabled={page === 0} onClick={() => setPage(page - 1)}>Newer</Button><Button variant="ghost" disabled={(page + 1) * 20 >= data.total} onClick={() => setPage(page + 1)}>Older</Button></div>
        </div>)}
    </div>
  );
}

