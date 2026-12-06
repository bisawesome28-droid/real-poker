// Display-only money helpers. All amounts are integer cents; the database is authoritative.

export const QUARTERS = [0, 25, 50, 75] as const;
export const MAX_ENTRY_CENTS = 100_000_000;

export function toCents(dollars: string, quarter: number): number | null {
  if (!/^\d{1,7}$/.test(dollars)) return null;
  if (!QUARTERS.includes(quarter as 0)) return null;
  const cents = Number(dollars) * 100 + quarter;
  if (!Number.isSafeInteger(cents) || cents > MAX_ENTRY_CENTS) return null;
  return cents;
}

export function fmt(cents: number | string | null | undefined, opts: { signed?: boolean } = {}): string {
  if (cents === null || cents === undefined || cents === '') return '—';
  const n = typeof cents === 'string' ? Number(cents) : cents;
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(Math.trunc(n));
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  const sign = n < 0 ? '-' : opts.signed && n > 0 ? '+' : '';
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
}

export function tone(cents: number | string | null | undefined): string {
  const n = Number(cents ?? 0);
  return n > 0 ? 'text-pos' : n < 0 ? 'text-neg' : 'text-fg';
}

export function duration(seconds: number | null | undefined): string {
  if (!seconds || seconds < 60) return seconds ? '<1m' : '0m';
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

export function initials(name: string): string {
  return name.trim().split(/\s+/).slice(0, 2).map(w => w[0]?.toUpperCase() ?? '').join('') || '?';
}

export const LEAGUE_COLORS: Record<string, string> = {
  red: '#DC2626', blue: '#3B82F6', green: '#16A34A', purple: '#8B5CF6',
  gold: '#CA8A04', orange: '#EA580C', teal: '#0D9488', silver: '#9CA3AF',
};
