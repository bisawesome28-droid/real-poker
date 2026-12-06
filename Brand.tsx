// Provisional brand assets. Replace public/logo.svg to change the mark everywhere.
export function Logo({ size = 32 }: { size?: number }) {
  return <img src={`${import.meta.env.BASE_URL}logo.svg`} alt="Real Poker" width={size} height={size} />;
}

export function Wordmark({ tagline = false }: { tagline?: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <Logo size={tagline ? 44 : 28} />
      <div className="leading-tight">
        <div className={`font-bold tracking-wide ${tagline ? 'text-2xl' : 'text-base'}`}>REAL <span className="text-brand">POKER</span></div>
        {tagline && <div className="text-sm text-muted">Home games made easy.</div>}
      </div>
    </div>
  );
}

export function Reliability({ r }: { r: any }) {
  if (!r) return null;
  if (r.new_player) return <span className="text-sm text-muted">New Player — Limited Payment History ({r.evaluated} evaluated)</span>;
  const tone = r.score >= 90 ? 'text-pos' : r.score >= 70 ? 'text-warn' : 'text-neg';
  return <span className="text-sm"><span className={`font-semibold ${tone}`}>{r.score}</span><span className="text-muted"> / 100 · {r.evaluated} evaluated</span></span>;
}

export const RELIABILITY_NOTE = 'This score reflects recorded payment confirmations and unresolved overdue obligations. Real Poker does not independently verify external payments.';
