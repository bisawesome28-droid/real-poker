import { Link, useNavigate } from 'react-router-dom';
import { AlertCircle, ChevronRight, Plus, QrCode, Users } from 'lucide-react';
import { useRpc } from '../lib/supabase';
import { Card, ErrorBox, LeagueIcon, Money, Section, Spinner } from '../components/ui';
import { fmt } from '../lib/money';

export function Home() {
  const { data, isLoading, error } = useRpc<any>('get_home');
  const nav = useNavigate();
  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox error={error} />;
  const p = data.payments;
  const fresh = data.leagues.length === 0 && !data.active_session && p.owe_count === 0 && p.owed_count === 0;
  const occupied = !!data.active_session;
  return (
    <div className="space-y-7">
      <div><div className="text-sm text-muted">Welcome back</div><h1 className="text-2xl font-bold">{data.profile.display_name}</h1></div>

      {data.actions.length > 0 && (
        <Section title="Needs your attention">
          <div className="space-y-2">
            {data.actions.map((a: any, i: number) => (
              <Link key={i} to={a.route} className="flex items-center gap-3 rounded-2xl border border-warn/40 bg-warn/10 p-3.5">
                <AlertCircle className="h-5 w-5 shrink-0 text-warn" />
                <div className="min-w-0 flex-1"><div className="text-sm font-semibold">{a.title}</div><div className="truncate text-xs text-muted">{a.detail}</div></div>
                <ChevronRight className="h-4 w-4 text-muted" />
              </Link>
            ))}
          </div>
        </Section>
      )}

      {fresh ? (
        <Section title="Get started">
          <div className="grid grid-cols-2 gap-3">
            <QuickAction to="/play?join=1" icon={QrCode} label="Join a session" />
            <QuickAction to="/leagues/join" icon={Users} label="Join a league" />
            <QuickAction to="/leagues/new" icon={Plus} label="Create a league" />
            <QuickAction to="/play?create=standalone" icon={Plus} label="One-off game" />
          </div>
        </Section>
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <QuickAction to={occupied ? `/session/${data.active_session.session_id}` : '/play?join=1'} icon={QrCode} label={occupied ? 'My game' : 'Join session'} />
          <QuickAction to="/play" icon={Plus} label="Create session" disabled={occupied} />
          <QuickAction to="/leagues/join" icon={Users} label="Join league" />
          <QuickAction to="/leagues/new" icon={Plus} label="Create league" />
        </div>
      )}

      {(p.owe_count > 0 || p.owed_count > 0) && (
        <Section title="Outstanding payments">
          <div className="grid grid-cols-2 gap-3">
            <Card onClick={() => nav('/payments?direction=outgoing&status=unresolved')}>
              <div className="text-xs text-muted">You owe</div>
              <div className="mt-1 text-2xl font-semibold"><Money cents={p.owe_cents} className={p.owe_cents > 0 ? 'text-neg' : ''} /></div>
              <div className="text-xs text-muted">{p.owe_count} obligation{p.owe_count === 1 ? '' : 's'}</div>
              {p.owe_pending_confirmation_cents > 0 && <div className="mt-1 text-xs text-warn">{fmt(p.owe_pending_confirmation_cents)} awaiting confirmation</div>}
              {p.owe_disputed_cents > 0 && <div className="text-xs text-neg">{fmt(p.owe_disputed_cents)} disputed</div>}
            </Card>
            <Card onClick={() => nav('/payments?direction=incoming&status=unresolved')}>
              <div className="text-xs text-muted">Owed to you</div>
              <div className="mt-1 text-2xl font-semibold"><Money cents={p.owed_cents} className={p.owed_cents > 0 ? 'text-pos' : ''} /></div>
              <div className="text-xs text-muted">{p.owed_count} obligation{p.owed_count === 1 ? '' : 's'}</div>
              {p.owed_pending_confirmation_cents > 0 && <div className="mt-1 text-xs text-warn">{fmt(p.owed_pending_confirmation_cents)} marked sent — confirm</div>}
              {p.owed_disputed_cents > 0 && <div className="text-xs text-neg">{fmt(p.owed_disputed_cents)} disputed</div>}
            </Card>
          </div>
        </Section>
      )}

      {data.leagues.length > 0 && (
        <Section title="My leagues" action={<Link to="/leagues" className="text-sm text-muted hover:text-fg">All</Link>}>
          <div className="space-y-2">{data.leagues.map((l: any) => <LeagueRow key={l.id} l={l} />)}</div>
        </Section>
      )}
    </div>
  );
}

function QuickAction({ to, icon: Icon, label, disabled }: { to: string; icon: any; label: string; disabled?: boolean }) {
  if (disabled) return <div className="flex flex-col items-start gap-3 rounded-2xl border border-line bg-card p-4 opacity-40" title="Finish your active game first"><Icon className="h-5 w-5" /><span className="text-sm font-medium">{label}</span></div>;
  return <Link to={to} className="flex flex-col items-start gap-3 rounded-2xl border border-line bg-card p-4 hover:border-muted/40"><Icon className="h-5 w-5 text-brand" /><span className="text-sm font-medium">{label}</span></Link>;
}

export function LeagueRow({ l }: { l: any }) {
  return (
    <Link to={`/leagues/${l.id}`} className="flex items-center gap-3 rounded-2xl border border-line bg-card p-3.5 hover:border-muted/40">
      <LeagueIcon name={l.name} color={l.accent_color} />
      <div className="min-w-0 flex-1">
        <div className="truncate font-semibold">{l.name}{l.status === 'archived' && <span className="ml-2 text-xs text-muted">archived</span>}</div>
        <div className="text-xs text-muted">{l.member_count} members · {l.role}{l.active_sessions > 0 && <span className="text-pos"> · game live</span>}</div>
      </div>
      <div className="text-right"><div className="text-xs text-muted">Your P&L</div>{l.my_pnl_cents === null ? <span className="text-sm text-muted">—</span> : <Money cents={l.my_pnl_cents} signed className="text-sm font-semibold" />}</div>
    </Link>
  );
}

