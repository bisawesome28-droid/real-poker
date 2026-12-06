import { createClient } from '@supabase/supabase-js';
import { QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
export const configured = Boolean(url && key);

export const supabase = createClient(url ?? 'http://localhost:54321', key ?? 'missing-anon-key', {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 10_000, retry: 1, refetchOnWindowFocus: true } },
});

// All consequential operations are server-side RPCs; the client never computes authoritative values.
export async function rpc<T = any>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw new Error(error.message || 'Something went wrong. Nothing was saved.');
  return data as T;
}

export function useRpc<T = any>(fn: string, args: Record<string, unknown> = {}, opts: { enabled?: boolean; refetchInterval?: number } = {}) {
  return useQuery<T>({ queryKey: [fn, args], queryFn: () => rpc<T>(fn, args), ...opts });
}

// Mutations invalidate every cached read on success: the server is the source of truth.
export function useAction<A extends Record<string, unknown>, T = any>(fn: string) {
  const qc = useQueryClient();
  return useMutation<T, Error, A>({
    mutationFn: (args) => rpc<T>(fn, args),
    onSuccess: () => qc.invalidateQueries(),
  });
}

export function newKey(): string {
  return crypto.randomUUID();
}
