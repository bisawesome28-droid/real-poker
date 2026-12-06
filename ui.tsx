import { useEffect, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Loader2, X } from 'lucide-react';
import { fmt, initials, LEAGUE_COLORS, tone } from '../lib/money';
import { queryClient } from '../lib/supabase';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'success';
const variants: Record<Variant, string> = {
  primary: 'bg-brand text-white hover:bg-red-700',
  secondary: 'bg-card text-fg border border-line hover:bg-[#2e2e33]',
  ghost: 'text-muted hover:text-fg hover:bg-card',
  danger: 'bg-transparent text-neg border border-neg/50 hover:bg-neg/10',
  success: 'bg-pos/90 text-black hover:bg-pos',
};

export function Button({ variant = 'primary', loading, className = '', children, disabled, ...p }:
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; loading?: boolean }) {
  return (
    <button {...p} disabled={disabled || loading}
      className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold transition disabled:opacity-50 ${variants[variant]} ${className}`}>
      {loading && <Loader2 className="h-4 w-4 animate-spin" />}{children}
    </button>
  );
}

export function LinkButton({ to, variant = 'primary', className = '', children }: { to: string; variant?: Variant; className?: string; children: ReactNode }) {
  return <Link to={to} className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold transition ${variants[variant]} ${className}`}>{children}</Link>;
}

export function Card({ className = '', children, onClick }: { className?: string; children: ReactNode; onClick?: () => void }) {
  return <div onClick={onClick} className={`rounded-2xl border border-line bg-card p-4 ${onClick ? 'cursor-pointer hover:border-muted/40' : ''} ${className}`}>{children}</div>;
}

export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between"><h2 className="text-base font-semibold">{title}</h2>{action}</div>
      {children}
    </section>
  );
}

export function PageTitle({ title, sub, action }: { title: string; sub?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-5 flex items-start justify-between gap-3">
      <div><h1 className="text-2xl font-bold tracking-tight">{title}</h1>{sub && <div className="mt-1 text-sm text-muted">{sub}</div>}</div>
      {action}
    </div>
  );
}

export function Input({ label, hint, ...p }: InputHTMLAttributes<HTMLInputElement> & { label?: string; hint?: string }) {
  return (
    <label className="block space-y-1.5">
      {label && <span className="text-sm font-medium">{label}</span>}
      <input {...p} className={`h-11 w-full rounded-xl border border-line bg-bg2 px-3 text-fg outline-none placeholder:text-muted/60 focus:border-muted ${p.className ?? ''}`} />
      {hint && <span className="block text-xs text-muted">{hint}</span>}
    </label>
  );
}

export function Select({ label, value, onChange, options }: { label?: string; value: string; onChange: (v: string) => void; options: { value: string; label: string }[] }) {
  return (
    <label className="block space-y-1.5">
      {label && <span className="text-sm font-medium">{label}</span>}
      <select value={value} onChange={e => onChange(e.target.value)} className="h-11 w-full rounded-xl border border-line bg-bg2 px-3 text-fg outline-none">
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}

export function Segmented<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: { value: T; label: string; hint?: string }[] }) {
  return (
    <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0,1fr))` }}>
      {options.map(o => (
        <button key={o.value} type="button" onClick={() => onChange(o.value)}
          className={`rounded-xl border p-3 text-left text-sm transition ${value === o.value ? 'border-brand bg-brand/10' : 'border-line bg-bg2 hover:border-muted/50'}`}>
          <div className="font-semibold">{o.label}</div>{o.hint && <div className="mt-0.5 text-xs text-muted">{o.hint}</div>}
        </button>
      ))}
    </div>
  );
}

export function Money({ cents, signed = false, className = '' }: { cents: number | string | null | undefined; signed?: boolean; className?: string }) {
  return <span className={`tabular ${signed ? tone(cents) : ''} ${className}`}>{fmt(cents as number, { signed })}</span>;
}

export function Badge({ tone: t = 'muted', children }: { tone?: 'muted' | 'warn' | 'pos' | 'neg' | 'brand'; children: ReactNode }) {
  const c = { muted: 'bg-line text-muted', warn: 'bg-warn/15 text-warn', pos: 'bg-pos/15 text-pos', neg: 'bg-neg/15 text-neg', brand: 'bg-brand/15 text-red-300' }[t];
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${c}`}>{children}</span>;
}

export function Spinner({ label = 'Loading…' }: { label?: string }) {
  return <div className="flex items-center gap-2 py-10 text-sm text-muted justify-center"><Loader2 className="h-4 w-4 animate-spin" />{label}</div>;
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  const msg = error instanceof Error ? error.message : String(error);
  return <div role="alert" className="rounded-xl border border-neg/40 bg-neg/10 px-3 py-2 text-sm text-neg">{msg}</div>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="rounded-2xl border border-dashed border-line p-6 text-center"><div className="font-medium">{title}</div>{children && <div className="mt-1 text-sm text-muted">{children}</div>}</div>;
}

export function LeagueIcon({ name, color, size = 40 }: { name: string; color: string; size?: number }) {
  return <div className="flex shrink-0 items-center justify-center rounded-xl font-bold text-white" style={{ width: size, height: size, background: LEAGUE_COLORS[color] ?? '#DC2626', fontSize: size * 0.38 }}>{initials(name)}</div>;
}

export function Avatar({ name, size = 32 }: { name: string; size?: number }) {
  return <div className="flex shrink-0 items-center justify-center rounded-full bg-line font-semibold text-fg" style={{ width: size, height: size, fontSize: size * 0.4 }}>{initials(name)}</div>;
}

export function Dialog({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 sm:items-center" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={title} onClick={e => e.stopPropagation()}
        className="safe-bottom max-h-[92vh] w-full overflow-y-auto rounded-t-3xl border border-line bg-bg2 p-5 sm:max-w-md sm:rounded-3xl">
        <div className="mb-4 flex items-center justify-between"><h3 className="text-lg font-semibold">{title}</h3>
          <button aria-label="Close" onClick={onClose} className="rounded-lg p-2 text-muted hover:bg-card"><X className="h-5 w-5" /></button></div>
        {children}
      </div>
    </div>
  );
}

// Reusable confirm dialog for consequential/destructive actions.
export function ConfirmButton({ label, title, body, confirmLabel, onConfirm, variant = 'secondary', confirmVariant = 'primary', className, disabled }:
  { label: ReactNode; title: string; body: ReactNode; confirmLabel: string; onConfirm: () => Promise<unknown>; variant?: Variant; confirmVariant?: Variant; className?: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  return (<>
    <Button variant={variant} className={className} disabled={disabled} onClick={() => { setErr(null); setOpen(true); }}>{label}</Button>
    <Dialog open={open} onClose={() => !busy && setOpen(false)} title={title}>
      <div className="space-y-4 text-sm text-muted">{body}</div>
      <div className="mt-4"><ErrorBox error={err} /></div>
      <div className="mt-5 flex gap-2">
        <Button variant="secondary" className="flex-1" onClick={() => setOpen(false)} disabled={busy}>Back</Button>
        <Button variant={confirmVariant} className="flex-1" loading={busy} onClick={async () => {
          setBusy(true); setErr(null);
          try { await onConfirm(); setOpen(false); queryClient.invalidateQueries(); } catch (e) { setErr(e); } finally { setBusy(false); }
        }}>{confirmLabel}</Button>
      </div>
    </Dialog>
  </>);
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return <div className="rounded-2xl border border-line bg-card p-4"><div className="text-xs text-muted">{label}</div><div className="mt-1 text-xl font-semibold tabular">{value}</div>{sub && <div className="mt-0.5 text-xs text-muted">{sub}</div>}</div>;
}
