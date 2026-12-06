import { Bar, BarChart, CartesianGrid, Cell, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { fmt } from '../lib/money';

const axis = { stroke: '#A1A1AA', fontSize: 11, tickLine: false, axisLine: false } as const;
const tip = { contentStyle: { background: '#1C1C20', border: '1px solid #34343A', borderRadius: 12, color: '#F4F4F5', fontSize: 12 }, labelStyle: { color: '#A1A1AA' } };
const shortDate = (v: string) => new Date(v).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const dollars = (v: number) => `$${Math.round(v / 100).toLocaleString()}`;

export function CumulativeChart({ data }: { data: { at: string; cumulative_cents: number; net_cents?: number; name?: string }[] }) {
  return (
    <div className="h-56 w-full">
      <ResponsiveContainer>
        <LineChart data={data.map(d => ({ ...d, v: Number(d.cumulative_cents) }))} margin={{ left: 4, right: 8, top: 8 }}>
          <CartesianGrid stroke="#34343A" vertical={false} />
          <XAxis dataKey="at" tickFormatter={shortDate} {...axis} minTickGap={24} />
          <YAxis tickFormatter={dollars} {...axis} width={56} />
          <Tooltip {...tip} labelFormatter={(v: any) => new Date(v).toLocaleDateString()}
            formatter={(v: any, _n: any, item: any) => [fmt(v, { signed: true }) + (item.payload.net_cents !== undefined ? ` (session ${fmt(item.payload.net_cents, { signed: true })})` : ''), 'Cumulative']} />
          <Line type="monotone" dataKey="v" stroke="#F4F4F5" strokeWidth={2} dot={{ r: 2 }} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function RankBars({ data, valueKey, money = false }: { data: any[]; valueKey: string; money?: boolean }) {
  const rows = data.map(d => ({ name: d.display_name, v: Number(d[valueKey]) }));
  return (
    <div className="w-full" style={{ height: Math.max(80, rows.length * 34 + 20) }}>
      <ResponsiveContainer>
        <BarChart data={rows} layout="vertical" margin={{ left: 0, right: 12 }}>
          <XAxis type="number" hide domain={[(min: number) => Math.min(0, min), (max: number) => Math.max(0, max)]} />
          <YAxis type="category" dataKey="name" {...axis} width={90} />
          <Tooltip {...tip} formatter={(v: any) => [money ? fmt(v, { signed: true }) : v.toLocaleString(), '']} cursor={{ fill: '#26262A' }} />
          <Bar dataKey="v" radius={[4, 4, 4, 4]}>
            {rows.map((r, i) => <Cell key={i} fill={money ? (r.v >= 0 ? '#22C55E' : '#F87171') : '#A1A1AA'} />)}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export function SimpleBars({ data, label }: { data: { label: string; value: number }[]; label: string }) {
  return (
    <div className="h-44 w-full">
      <ResponsiveContainer>
        <BarChart data={data} margin={{ left: 0, right: 8, top: 8 }}>
          <CartesianGrid stroke="#34343A" vertical={false} />
          <XAxis dataKey="label" {...axis} minTickGap={8} />
          <YAxis allowDecimals={false} {...axis} width={28} />
          <Tooltip {...tip} formatter={(v: any) => [v, label]} cursor={{ fill: '#26262A' }} />
          <Bar dataKey="value" fill="#A1A1AA" radius={[4, 4, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export function MultiLine({ series }: { series: { display_name: string; points: { at: string; cumulative_cents: number }[] }[] }) {
  const palette = ['#F4F4F5', '#60A5FA', '#FBBF24', '#C084FC', '#2DD4BF', '#FB923C', '#A1A1AA', '#F472B6'];
  const times = [...new Set(series.flatMap(s => s.points.map(p => p.at)))].sort();
  const rows = times.map(at => {
    const r: any = { at };
    series.forEach((s, i) => { const last = s.points.filter(p => p.at <= at).pop(); if (last) r['s' + i] = Number(last.cumulative_cents); });
    return r;
  });
  return (
    <div className="h-60 w-full">
      <ResponsiveContainer>
        <LineChart data={rows} margin={{ left: 4, right: 8, top: 8 }}>
          <CartesianGrid stroke="#34343A" vertical={false} />
          <XAxis dataKey="at" tickFormatter={shortDate} {...axis} minTickGap={24} />
          <YAxis tickFormatter={dollars} {...axis} width={56} />
          <Tooltip {...tip} labelFormatter={(v: any) => new Date(v).toLocaleDateString()} formatter={(v: any, k: any) => [fmt(v, { signed: true }), series[Number(k.slice(1))]?.display_name]} />
          {series.map((_, i) => <Line key={i} type="monotone" dataKey={'s' + i} stroke={palette[i % palette.length]} strokeWidth={2} dot={false} connectNulls />)}
        </LineChart>
      </ResponsiveContainer>
      <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted">{series.map((s, i) => <span key={i} className="flex items-center gap-1"><span className="h-2 w-2 rounded-full" style={{ background: palette[i % palette.length] }} />{s.display_name}</span>)}</div>
    </div>
  );
}
