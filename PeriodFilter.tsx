import { Input } from './ui';

export type Period = { period: string; from?: string; to?: string };
const OPTS = [['last', 'Last session'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year'], ['lifetime', 'Lifetime'], ['custom', 'Custom']] as const;

export function periodArgs(p: Period) {
  return {
    p_period: p.period,
    p_from: p.period === 'custom' && p.from ? new Date(p.from + 'T00:00:00').toISOString() : null,
    p_to: p.period === 'custom' && p.to ? new Date(new Date(p.to + 'T00:00:00').getTime() + 86_400_000).toISOString() : null,
  };
}

export function PeriodFilter({ value, onChange }: { value: Period; onChange: (p: Period) => void }) {
  return (
    <div className="space-y-2">
      <div className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1">
        {OPTS.map(([k, label]) => (
          <button key={k} onClick={() => onChange({ ...value, period: k })}
            className={`shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium ${value.period === k ? 'border-fg bg-fg text-bg' : 'border-line text-muted hover:text-fg'}`}>{label}</button>
        ))}
      </div>
      {value.period === 'custom' && (
        <div className="grid grid-cols-2 gap-2">
          <Input type="date" aria-label="From" value={value.from ?? ''} onChange={e => onChange({ ...value, from: e.target.value })} />
          <Input type="date" aria-label="To" value={value.to ?? ''} onChange={e => onChange({ ...value, to: e.target.value })} />
        </div>
      )}
    </div>
  );
}
