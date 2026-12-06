import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { Bell, CircleDollarSign, Home, Spade, User, Users, X } from 'lucide-react';
import { useAuth, useRealtimeInvalidation } from '../lib/auth';
import { queryClient, rpc, useRpc } from '../lib/supabase';
import { duration, fmt, initials } from '../lib/money';
import { Wordmark } from './Brand';

const NAV = [
  { to: '/home', label: 'Home', icon: Home },
  { to: '/leagues', label: 'Leagues', icon: Users },
  { to: '/play', label: 'Play', icon: Spade, primary: true },
  { to: '/payments', label: 'Payments', icon: CircleDollarSign },
  { to: '/account', label: 'Account', icon: User },
];

const BANNER: Record<string, { label: string; action: string; tone: string }> = {
  playing: { label: 'Currently playing', action: 'Return to game', tone: 'border-pos/50 bg-pos/10' },
  joined: { label: 'Joined — submit your buy-in', action: 'Return to game', tone: 'border-pos/50 bg-pos/10' },
  host_managing: { label: 'Hosting', action: 'Manage session', tone: 'border-line bg-card' },
  cashout_required: { label: 'Cash-out required', action: 'Enter cash-out', tone: 'border-warn bg-warn/15' },
  awaiting_verification: { label: 'Awaiting verification', action: 'View', tone: 'border-warn/60 bg-warn/10' },
  cashout_rejected: { label: 'Cash-out rejected', action: 'Correct cash-out', tone: 'border-neg bg-neg/15' },
  correction_required: { label: 'Correction needs your response', action: 'Review', tone: 'border-warn bg-warn/15' },
  host_finalization_required: { label: 'Finalization required', action: 'Reconcile & finalize', tone: 'border-warn bg-warn/15' },
};

function useTick(ms: number) { const [, s] = useState(0); useEffect(() => { const i = setInterval(() => s(x => x + 1), ms); return () => clearInterval(i); }, [ms]); }

// Persistent, non-dismissible active-session banner reconstructed from the backend.
export function ActiveBanner() {
  const { data: a } = useRpc<any>('get_my_active_session', {}, { refetchInterval: 20_000 });
  const loc = useLocation();
  useTick(30_000);
  if (!a) return null;
  const b = BANNER[a.state] ?? BANNER.playing;
  const route = a.is_admin && ['host_managing', 'host_finalization_required'].includes(a.state) ? `/session/${a.session_id}/host` : `/session/${a.session_id}`;
  const since = a.my_playing_since ? Math.floor((Date.now() - new Date(a.my_playing_since).getTime()) / 1000) : null;
  const onPage = loc.pathname.startsWith(`/session/${a.session_id}`);
  return (
    <div className={`border-b ${b.tone}`}>
      <div className="mx-auto flex max-w-3xl items-center gap-3 px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold">{b.label} · {a.name}</div>
          <div className="truncate text-xs text-muted">
            {a.league_name ? a.league_name + ' · ' : ''}{a.status}
            {since !== null && ` · ${duration(since)}`}
            {Number(a.my_verified_buy_ins_cents) > 0 && ` · in ${fmt(a.my_verified_buy_ins_cents)}`}
            {a.is_admin && a.pending_verifications > 0 && ` · ${a.pending_verifications} to verify`}
          </div>
        </div>
        {!onPage && <Link to={route} className="shrink-0 rounded-lg bg-fg px-3 py-2 text-xs font-semibold text-bg">{b.action}</Link>}
        {onPage && a.is_admin && !loc.pathname.endsWith('/host') && <Link to={`/session/${a.session_id}/host`} className="shrink-0 rounded-lg bg-fg px-3 py-2 text-xs font-semibold text-bg">Host view</Link>}
      </div>
    </div>
  );
}

// Latest unread notification as a dismissible banner (dismissal never resolves the underlying task).
function NotificationBanner() {
  const { data } = useRpc<any[]>('list_notifications', { p_limit: 5, p_offset: 0 });
  const n = data?.find(x => !x.read_at);
  if (!n) return null;
  return (
    <div className="mx-auto mt-3 flex max-w-3xl items-start gap-2 px-4">
      <Link to={n.route ?? '/notifications'} onClick={() => rpc('mark_notifications_read', { p_ids: [n.id] })} className="min-w-0 flex-1 rounded-2xl border border-line bg-bg2 p-3">
        <div className="text-sm font-semibold">{n.title}</div><div className="truncate text-xs text-muted">{n.message}</div>
      </Link>
      <button aria-label="Dismiss notification" onClick={() => rpc('dismiss_notification', { p_id: n.id }).then(() => queryClient.invalidateQueries())} className="mt-2 rounded-lg p-2 text-muted hover:bg-card"><X className="h-4 w-4" /></button>
    </div>
  );
}

export function AppShell() {
  const { session } = useAuth();
  const loc = useLocation();
  useRealtimeInvalidation(session?.user.id);
  const { data: home } = useRpc<any>('get_home');
  useEffect(() => { rpc('process_due_sessions').catch(() => {}); }, []); // backup for the server scheduler
  const unread = home?.unread_notifications ?? 0;
  const name = home?.profile?.display_name ?? '';
  return (
    <div className="min-h-screen md:flex">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-line bg-bg2 p-4 md:flex">
        <Link to="/home" className="mb-8 px-2"><Wordmark /></Link>
        <nav className="space-y-1">
          {NAV.map(n => (
            <NavLink key={n.to} to={n.to} className={({ isActive }) => `flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium ${isActive ? 'bg-card text-fg' : 'text-muted hover:text-fg'} ${n.primary ? 'text-brand' : ''}`}>
              <n.icon className="h-5 w-5" />{n.label}
            </NavLink>
          ))}
        </nav>
      </aside>
      <div className="min-w-0 flex-1">
        <header className="safe-top sticky top-0 z-30 border-b border-line bg-bg/95 backdrop-blur">
          <div className="mx-auto flex h-14 max-w-3xl items-center justify-between px-4">
            <Link to="/home" className="md:invisible"><Wordmark /></Link>
            <div className="flex items-center gap-2">
              <Link to="/notifications" aria-label={`Notifications, ${unread} unread`} className="relative rounded-xl p-2.5 text-muted hover:bg-card hover:text-fg">
                <Bell className="h-5 w-5" />
                {unread > 0 && <span className="absolute right-1 top-1 min-w-4 rounded-full bg-brand px-1 text-center text-[10px] font-bold text-white">{unread > 99 ? '99+' : unread}</span>}
              </Link>
              <Link to="/account" aria-label="Account" className="flex h-9 w-9 items-center justify-center rounded-full bg-card text-xs font-semibold">{initials(name)}</Link>
            </div>
          </div>
          <ActiveBanner />
        </header>
        {home?.profile && !home.profile.email_verified && (
          <div className="mx-auto max-w-3xl px-4 pt-3 text-sm text-warn">Verify your email address to join games and leagues.</div>
        )}
        {!loc.pathname.startsWith('/notifications') && <NotificationBanner />}
        <main className="mx-auto max-w-3xl px-4 pb-28 pt-5 md:pb-10"><Outlet /></main>
      </div>
      <nav className="safe-bottom fixed inset-x-0 bottom-0 z-30 border-t border-line bg-bg2/95 backdrop-blur md:hidden">
        <div className="grid grid-cols-5">
          {NAV.map(n => (
            <NavLink key={n.to} to={n.to} className={({ isActive }) => `flex flex-col items-center gap-1 py-2 text-[11px] font-medium ${isActive ? 'text-fg' : 'text-muted'}`}>
              {n.primary
                ? <span className="-mt-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-brand text-white shadow-lg"><n.icon className="h-6 w-6" /></span>
                : <n.icon className="h-5 w-5" />}
              {n.label}
            </NavLink>
          ))}
        </div>
      </nav>
    </div>
  );
}
