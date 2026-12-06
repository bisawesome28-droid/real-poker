import { QUARTERS, fmt, toCents } from '../lib/money';

// The single monetary input used for every buy-in and cash-out: whole dollars + quarter selector.
export function MoneyInput({ dollars, quarter, onChange, label = 'Amount', autoFocus }:
  { dollars: string; quarter: number; onChange: (dollars: string, quarter: number) => void; label?: string; autoFocus?: boolean }) {
  const cents = toCents(dollars || '0', quarter);
  return (
    <div className="space-y-2">
      <span className="text-sm font-medium">{label}</span>
      <div className="flex items-stretch gap-2">
        <div className="flex flex-1 items-center rounded-xl border border-line bg-bg2 px-3 focus-within:border-muted">
          <span className="text-2xl text-muted">$</span>
          <input aria-label="Whole dollars" inputMode="numeric" pattern="[0-9]*" autoFocus={autoFocus} placeholder="0"
            value={dollars} onChange={e => onChange(e.target.value.replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, 7), quarter)}
            className="h-14 w-full bg-transparent px-1 text-3xl font-semibold tabular outline-none" />
        </div>
        <div role="radiogroup" aria-label="Cents" className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-bg2 p-1">
          {QUARTERS.map(q => (
            <button key={q} type="button" role="radio" aria-checked={quarter === q} onClick={() => onChange(dollars, q)}
              className={`min-w-12 rounded-lg px-2 text-sm font-semibold tabular ${quarter === q ? 'bg-brand text-white' : 'text-muted hover:text-fg'}`}>
              .{String(q).padStart(2, '0')}
            </button>
          ))}
        </div>
      </div>
      <div className="text-sm text-muted">Total: <span className="font-semibold text-fg tabular">{cents === null ? 'Invalid' : fmt(cents)}</span></div>
    </div>
  );
}
