import { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { rpc, useAction, useRpc } from '../lib/supabase';
import { Badge, Button, Card, ConfirmButton, Empty, ErrorBox, Input, LeagueIcon, LinkButton, Money, PageTitle, Section, Segmented, Select, Spinner } from '../components/ui';

const MODE_INFO = {
  direct: { label: 'Direct settlement', hint: 'Players settle with each other at the end. No banker.' },
  banker: { label: 'Banker (you)', hint: 'Players pay you upfront; you pay out cash-outs at the end.' },
};

function tokenFrom(input: string) { const m = input.match(/invite\/session\/([a-f0-9]{32,})/i); return m ? m[1] : input.trim(); }

export function Play() {
  const [params] = useSearchParams();
  const { data, isLoading, error } = useRpc<any>('get_play_hub');
  const [link, setLink] = useState('');
  const nav = useNavigate();
  const join = useAction<{ p_session: string; p_token: null }, string>('join_session');
  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox error={error} />;
  const a = data.active;
  const createMode = params.get('create');
  if (createMode && !a) return <CreateSession hub={data} initialType={createMode === 'league' ? 'league' : createMode === 'standalone' ? 'standalone' : undefined} initialLeague={params.get('league') ?? undefined} />;
  return (
    <div className="space-y-7">
      <PageTitle title="Play" />
      {a ? (
        <Card className="space-y-3 border-pos/40">
          <div><div className="text-xs text-muted">Your active game</div><div className="text-lg font-semibold">{a.name}</div><div className="text-sm text-muted">{a.league_name ?? 'Standalone'} · {a.status}</div></div>
          <div className="flex gap-2"><LinkButton to={`/session/${a.session_id}`} className="flex-1">Return to game</LinkButton>{a.is_admin && <LinkButton to={`/session/${a.session_id}/host`} variant="secondary" className="flex-1">Manage</LinkButton>}</div>
          <p className="text-xs text-muted">You can be in one active game at a time.</p>
        </Card>
      ) : (
        <>
          <Section title="Join a session">
            <p className="text-sm text-muted">Scan the host's session QR code with your camera, or paste the link.</p>
            <div className="flex gap-2"><div className="flex-1"><Input aria-label="Session link" value={link} onChange={e => setLink(e.target.value)} placeholder="Session invitation link" /></div>
              <Button disabled={!link.trim()} onClick={() => nav(`/invite/session/${tokenFrom(link)}`)}>Go</Button></div>
          </Section>
          <Section title="Create a session">
            <div className="grid grid-cols-2 gap-3">
              <LinkButton to="/play?create=league" variant="secondary" className={data.manageable_leagues.length ? '' : 'pointer-events-none opacity-40'}>League session</LinkButton>
              <LinkButton to="/play?create=standalone" variant="secondary">Standalone game</LinkButton>
            </div>
            {!data.manageable_leagues.length && <p className="text-xs text-muted">League sessions are created by league owners and moderators.</p>}
          </Section>
        </>
      )}
      {data.drafts.length > 0 && !a && (
        <Section title="Your drafts">{data.drafts.map((d: any) => <DraftCard key={d.id} d={d} />)}</Section>
      )}
      {data.league_sessions.length > 0 && (
        <Section title="Live league games">
          {data.league_sessions.map((s: any) => (
            <Card key={s.id} className="flex items-center gap-3">
              <LeagueIcon name={s.league_name} color={s.league_color} size={36} />
              <div className="min-w-0 flex-1"><div className="truncate font-semibold">{s.name}</div><div className="text-xs text-muted">{s.league_name} · {s.host_name} · {s.player_count} players</div></div>
              {s.joined ? <LinkButton to={`/session/${s.id}`} variant="secondary">Open</LinkButton>
                : s.status === 'open' && !a ? <Button onClick={() => join.mutate({ p_session: s.id, p_token: null }, { onSuccess: r => r === 'participant' && nav(`/session/${s.id}`) })}>Join</Button>
                : <Badge>{s.status}</Badge>}
            </Card>))}
          <ErrorBox error={join.error} />{join.data === 'pending' && <p className="text-sm text-warn">Request sent — the host will approve you.</p>}
        </Section>
      )}
      {data.recent.length > 0 && (
        <Section title="Recent">
          {data.recent.map((r: any) => (
            <Link key={r.id} to={`/session/${r.id}`} className="flex items-center justify-between rounded-2xl border border-line bg-card p-3.5">
              <div><div className="font-medium">{r.name}</div><div className="text-xs text-muted">{r.status} · {new Date(r.at).toLocaleDateString()}</div></div>
              {r.net_cents !== null && <Money cents={r.net_cents} signed className="font-semibold" />}
            </Link>))}
        </Section>
      )}
    </div>
  );
}

function DraftCard({ d }: { d: any }) {
  return (
    <Card className="flex items-center justify-between gap-3">
      <div><div className="font-medium">{d.name}</div><div className="text-xs text-muted">{d.league_name ?? 'Standalone'} · {MODE_INFO[d.settlement_mode as 'direct'].label}</div></div>
      <PublishButton id={d.id} mode={d.settlement_mode} />
    </Card>
  );
}

function PublishButton({ id, mode }: { id: string; mode: 'direct' | 'banker' }) {
  const nav = useNavigate();
  return <ConfirmButton variant="primary" label="Publish" title="Publish session" confirmLabel={`Publish with ${MODE_INFO[mode].label}`}
    body={<><p><span className="font-semibold text-fg">{MODE_INFO[mode].label}:</span> {MODE_INFO[mode].hint}</p>
      <p className="text-warn">The settlement mode{mode === 'banker' ? ' and banker (you)' : ''} cannot be changed after publishing. Publishing also makes this your one active game.</p></>}
    onConfirm={async () => { await rpc('publish_session', { p_session: id, p_confirm_mode: mode }); nav(`/session/${id}/host`); }} />;
}

function CreateSession({ hub, initialType, initialLeague }: { hub: any; initialType?: 'league' | 'standalone'; initialLeague?: string }) {
  const last = hub.last_settings ?? {};
  const leagues: any[] = hub.manageable_leagues;
  const [type, setType] = useState<'league' | 'standalone'>(initialType ?? (leagues.length && last.type === 'league' ? 'league' : 'standalone'));
  const [league, setLeague] = useState<string>(initialLeague ?? (leagues.find(l => l.id === last.league_id)?.id ?? leagues[0]?.id ?? ''));
  const leagueName = leagues.find(l => l.id === league)?.name;
  const dateLabel = new Date().toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const [name, setName] = useState('');
  const [admission, setAdmission] = useState<'auto' | 'approval'>(last.admission ?? 'auto');
  const [mode, setMode] = useState<'direct' | 'banker'>(last.mode ?? 'direct');
  const [draftId, setDraftId] = useState<string | null>(null);
  const create = useAction<any, string>('create_session');
  useEffect(() => { if (type === 'league' && !leagues.length) setType('standalone'); }, [type, leagues.length]);
  const defaultName = `${type === 'league' && leagueName ? leagueName + ' — ' : ''}${dateLabel}`.slice(0, 60);
  if (draftId) return (
    <div className="space-y-5">
      <PageTitle title="Ready to publish" sub="Players can join only after you publish." />
      <Card><div className="font-semibold">{name || defaultName}</div><div className="text-sm text-muted">{type === 'league' ? leagueName : 'Standalone'} · {admission === 'auto' ? 'Auto join' : 'Host approval'} · {MODE_INFO[mode].label}</div></Card>
      <PublishButton id={draftId} mode={mode} />
      <Button variant="ghost" onClick={() => setDraftId(null)}>Back</Button>
    </div>
  );
  return (
    <div className="space-y-5">
      <PageTitle title="New session" sub={<Link to="/play" className="underline">Cancel</Link>} />
      <Segmented value={type} onChange={setType} options={[{ value: 'league', label: 'League session', hint: 'Counts toward league stats' }, { value: 'standalone', label: 'Standalone', hint: 'One-off night, no long-term stats' }]} />
      {type === 'league' && (leagues.length ? <Select label="League" value={league} onChange={setLeague} options={leagues.map(l => ({ value: l.id, label: l.name }))} /> : <p className="text-sm text-muted">You don't administer any league.</p>)}
      <Input label="Session name" maxLength={60} placeholder={defaultName} value={name} onChange={e => setName(e.target.value)} />
      <div className="space-y-2"><span className="text-sm font-medium">Admission</span>
        <Segmented value={admission} onChange={setAdmission} options={[{ value: 'auto', label: 'Auto join', hint: 'Anyone with the QR joins' }, { value: 'approval', label: 'Host approval', hint: 'You approve each player' }]} /></div>
      <div className="space-y-2"><span className="text-sm font-medium">Settlement</span>
        <Segmented value={mode} onChange={setMode} options={[{ value: 'direct', ...MODE_INFO.direct }, { value: 'banker', ...MODE_INFO.banker }]} /></div>
      <ErrorBox error={create.error} />
      <Button className="w-full" loading={create.isPending} disabled={type === 'league' && !league}
        onClick={() => create.mutate({ p_type: type, p_league: type === 'league' ? league : null, p_name: name.trim() || defaultName, p_admission: admission, p_mode: mode }, { onSuccess: setDraftId })}>Continue</Button>
    </div>
  );
}

export function SessionInvite() {
  const { token = '' } = useParams();
  const { data, isLoading, error } = useRpc<any>('get_session_invite', { p_token: token });
  const join = useAction<{ p_session: null; p_token: string }, string>('join_session');
  const nav = useNavigate();
  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox error={error} />;
  if (data.my_status === 'participant') return <Navigate to={`/session/${data.session_id}`} replace />;
  return (
    <Card className="space-y-4 text-center">
      <div><div className="text-xs uppercase tracking-wide text-muted">{data.league_name ?? 'Standalone game'}</div><h1 className="text-xl font-bold">{data.name}</h1>
        <div className="text-sm text-muted">Host {data.host} · {data.player_count} players · {data.settlement_mode === 'banker' ? 'Banker settlement' : 'Direct settlement'}</div></div>
      {data.status !== 'open' ? <p className="text-muted">This session is no longer admitting players.</p>
        : !data.is_member ? <Empty title="League members only">Join {data.league_name} first, using its league QR code.</Empty>
        : data.my_status === 'pending' || join.data === 'pending' ? <p className="text-warn">Request sent. The host will approve you shortly.</p>
        : <><ErrorBox error={join.error} /><Button className="w-full" loading={join.isPending} onClick={() => join.mutate({ p_session: null, p_token: token }, { onSuccess: r => r === 'participant' && nav(`/session/${data.session_id}`) })}>{data.admission_mode === 'auto' ? 'Join game' : 'Request to join'}</Button></>}
    </Card>
  );
}
