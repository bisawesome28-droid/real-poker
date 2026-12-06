import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Session } from '@supabase/supabase-js';
import { queryClient, supabase } from './supabase';

type AuthState = { session: Session | null; loading: boolean };
const Ctx = createContext<AuthState>({ session: null, loading: true });

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ session: null, loading: true });
  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setState({ session: data.session, loading: false }));
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      // Never let one account's private cached data leak into another.
      if (event === 'SIGNED_OUT' || event === 'SIGNED_IN') queryClient.clear();
      setState({ session, loading: false });
    });
    return () => data.subscription.unsubscribe();
  }, []);
  return <Ctx.Provider value={state}>{children}</Ctx.Provider>;
}

export const useAuth = () => useContext(Ctx);

// Only allow internal, same-origin paths as post-login destinations.
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return '/home';
  return next;
}

// Realtime: RLS-filtered change events act as invalidation signals; data is then re-fetched through authorized RPCs.
export function useRealtimeInvalidation(userId: string | undefined) {
  useEffect(() => {
    if (!userId) return;
    const invalidate = () => queryClient.invalidateQueries();
    const ch = supabase.channel('rp-' + userId)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'notifications', filter: `recipient_id=eq.${userId}` }, invalidate)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'sessions' }, invalidate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payment_obligations' }, invalidate)
      .subscribe((status) => { if (status === 'SUBSCRIBED') invalidate(); });
    const online = () => invalidate();
    window.addEventListener('online', online);
    return () => { window.removeEventListener('online', online); supabase.removeChannel(ch); };
  }, [userId]);
}
