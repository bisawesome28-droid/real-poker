import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { useAction, useRpc } from '../lib/supabase';
import { fmt } from '../lib/money';
import { Badge, Button, Card, Dialog, Empty, ErrorBox, Input, LinkButton, Money, PageTitle, Section, Select, Spinner } from '../components/ui';
import { RELIABILITY_NOTE } from '../components/Brand';

const STATUS: Record<string, [string, any]> = {
  outstanding: ['Outstanding', 'muted'], marked_sent: ['Marked sent', 'warn'], confirmed_received: ['Confirmed received', 'pos'], disputed: ['Disputed', 'neg'], cancelled: ['Cancelled', 'muted'],
};
const CATEGORY: Record<string, string> = {
  direct_settlement: 'Session settlement', banker_upfront_buy_in: 'Upfront buy-in (banker)', banker_cash_out: 'Banker cash-out',
  banker_funding_correction: 'Banker funding correction', banker_refund: 'Banker refund', banker_shortfall: 'Banker adjustment',
};

export function PaymentRow({ o }: { o: any }) {
  return (
    <Link to={`/payments/${o.id}`} className="flex items-center gap-3 rounded-2xl border border-line bg-card p-3.5 hover:border-muted/40">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-semibold">{o.direction === 'outgoing' ? `To ${o.counterparty_name}` : `From ${o.counterparty_name}`}</div>
        <div className="truncate text-xs text-muted">{o.session_name} · {o.league_name ?? 'Standalone'} · {new Date(o.created_at).toLocaleDateString()}</div>
        <div className="mt-1 flex gap-1"><Badge tone={STATUS[o.status][1]}>{STATUS[o.status][0]}</Badge>{o.overdue && <Badge tone="neg">Overdue</Badge>}</div>
      </div>
      <Money cents={o.amount_cents} className={`font-semibold ${o.direction === 'outgoing' ? 'text-neg' : 'text-pos'}`} />
      <ChevronRight className="h-4 w-4 text-muted" />
    </Link>
  );
}

export function Payments() {
  const [params, setParams] = useSearchParams();
  const direction = params.get('direction') ?? '';
  const status = params.get('status') ?? 'unresolved';
  const scope = params.get('scope') ?? '';
  const [page, setPage] = useState(0);
  const { data: leagues } = useRpc<any[]>('list_my_leagues');
  const { data, isLoading, error } = useRpc<any>('list_payments', {
    p_direction: direction || null, p_status: status || null, p_counterparty: null,
    p_league: scope && scope !== 'standalone' ? scope : null, p_standalone: scope === 'standalone' ? true : null,
    p_from: params.get('from') ? new Date(params.get('from')!).toISOString() : null, p_to: null, p_limit: 25, p_offset: page * 25 });
  const set = (k: string, v: string) => { const n = new URLSearchParams(params); v ? n.set(k, v) : n.delete(k); setParams(n); setPage(0); };
  return (
    <div className="space-y-5">
      <PageTitle title="Payments" sub="Real Poker records obligations — payments happen outside the app." action={<LinkButton to="/payments/reviews" variant="ghost">Reviews</LinkButton>} />
      <div className="grid grid-cols-3 gap-2">
        <Select value={direction} onChange={v => set('direction', v)} options={[{ value: '', label: 'All' }, { value: 'outgoing', label: 'I owe' }, { value: 'incoming', label: 'Owed to me' }]} />
        <Select value={status} onChange={v => set('status', v)} options={[{ value: 'unresolved', label: 'Unresolved' }, { value: '', label: 'Any status' }, { value: 'outstanding', label: 'Outstanding' }, { value: 'marked_sent', label: 'Marked sent' }, { value: 'disputed', label: 'Disputed' }, { value: 'confirmed_received', label: 'Confirmed' }]} />
        <Select value={scope} onChange={v => set('scope', v)} options={[{ value: '', label: 'All games' }, { value: 'standalone', label: 'Standalone' }, ...(leagues ?? []).map(l => ({ value: l.id, label: l.name }))]} />
      </div>
      <Input type="date" aria-label="Since date" value={params.get('from') ?? ''} onChange={e => set('from', e.target.value)} hint="Optional: only show obligations created since this date" />
      {isLoading ? <Spinner /> : error ? <ErrorBox error={error} /> : data.items.length === 0 ? <Empty title="Nothing here">No payment obligations match these filters.</Empty> : (
        <div className="space-y-2">
          {data.items.map((o: any) => <PaymentRow key={o.id} o={o} />)}
          <div className="flex justify-between pt-2 text-sm text-muted"><Button variant="ghost" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</Button><span className="self-center">{data.total} total</span><Button variant="ghost" disabled={(page + 1) * 25 >= data.total} onClick={() => setPage(page + 1)}>Next</Button></div>
        </div>)}
    </div>
  );
}

export function PaymentDetail() {
  const { id = '' } = useParams();
  const { data: o, isLoading, error } = useRpc<any>('get_payment', { p_payment: id });
  const sent = useAction<any>('mark_payment_sent');
  const recv = useAction<any>('confirm_payment_received');
  const notRecv = useAction<any>('report_payment_not_received');
  const appeal = useAction<any>('submit_reliability_appeal');
  const [dispute, setDispute] = useState(false); const [note, setNote] = useState('');
  const [ap, setAp] = useState(false); const [reason, setReason] = useState('received_not_confirmed'); const [expl, setExpl] = useState('');
  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox error={error} />;
  const out = o.direction === 'outgoing'; const open = ['outstanding', 'marked_sent', 'disputed'].includes(o.status);
  return (
    <div className="space-y-5">
      <PageTitle title={out ? `You owe ${o.counterparty_name}` : `${o.counterparty_name} owes you`} sub={<Link to="/payments" className="underline">All payments</Link>} />
      <Card className="space-y-3 text-center">
        <Money cents={o.amount_cents} className="text-4xl font-bold" />
        <div className="flex justify-center gap-1"><Badge tone={STATUS[o.status][1]}>{STATUS[o.status][0]}</Badge>{o.overdue && <Badge tone="neg">Overdue</Badge>}</div>
        <div className="text-sm text-muted">{CATEGORY[o.category]} · <Link to={`/session/${o.session_id}`} className="underline">{o.session_name}</Link>{o.league_name && ` · ${o.league_name}`}</div>
        <div className="text-xs text-muted">Due {new Date(o.due_at).toLocaleString()}</div>
      </Card>
      <ErrorBox error={sent.error || recv.error || notRecv.error || appeal.error} />

      {out && open && (
        <Section title="Pay outside Real Poker">
          {o.recipient_contacts.length ? <div className="space-y-1">{o.recipient_contacts.map((c: any) => <div key={c.provider} className="flex justify-between rounded-xl border border-line bg-bg2 p-3 text-sm"><span className="capitalize text-muted">{c.provider}</span><span className="font-medium">{c.identifier}</span></div>)}</div>
            : <p className="text-sm text-muted">{o.counterparty_name} hasn't added payment contact details.</p>}
          {o.status === 'marked_sent' ? <p className="text-sm text-warn">You marked this as sent. Waiting for {o.counterparty_name} to confirm.</p>
            : <Button className="w-full" loading={sent.isPending} onClick={() => sent.mutate({ p_payment: id })}>I paid {fmt(o.amount_cents)}</Button>}
          {o.status === 'disputed' && <p className="text-sm text-neg">{o.counterparty_name} reported not receiving this. Check the transfer, then mark it sent again if appropriate.</p>}
        </Section>)}

      {!out && open && (
        <Section title="Confirm receipt">
          {o.status === 'marked_sent' && <p className="text-sm">{o.counterparty_name} has marked this payment as sent. Check your external payment account before confirming.</p>}
          <Button variant="success" className="w-full" loading={recv.isPending} onClick={() => recv.mutate({ p_payment: id })}>Payment received</Button>
          {o.status === 'marked_sent' && <Button variant="danger" className="w-full" onClick={() => setDispute(true)}>Not received</Button>}
        </Section>)}

      <p className="text-xs text-muted">Status reflects what the two parties report. Real Poker does not process, verify or guarantee external payments.</p>

      {out && o.status !== 'cancelled' && (!o.appeal || ['rejected', 'approved_exclusion', 'resolved_by_parties'].includes(o.appeal.status)) && (
        <Button variant="ghost" className="w-full" onClick={() => setAp(true)}>Appeal reliability evaluation</Button>)}
      {o.appeal && <Card className="text-sm"><div className="font-medium">Appeal: {o.appeal.status.replace(/_/g, ' ')}</div>{o.appeal.resolution_reason && <div className="text-muted">{o.appeal.resolution_reason}</div>}</Card>}

      <Section title="History">
        <div className="space-y-1 text-sm">{o.events.map((e: any, i: number) => <div key={i} className="flex justify-between text-muted"><span>{e.type.replace(/_/g, ' ')}{e.by_me ? ' (you)' : ''}{e.note ? ` — ${e.note}` : ''}</span><span>{new Date(e.at).toLocaleString()}</span></div>)}</div>
      </Section>

      <Dialog open={dispute} onClose={() => setDispute(false)} title="Report not received">
        <div className="space-y-4"><p className="text-sm text-muted">The obligation stays open and {o.counterparty_name} is notified.</p>
          <Input label="Optional note" value={note} onChange={e => setNote(e.target.value)} maxLength={500} />
          <Button variant="danger" className="w-full" loading={notRecv.isPending} onClick={() => notRecv.mutate({ p_payment: id, p_explanation: note }, { onSuccess: () => setDispute(false) })}>Report not received</Button></div>
      </Dialog>
      <Dialog open={ap} onClose={() => setAp(false)} title="Appeal reliability evaluation">
        <div className="space-y-4">
          <p className="text-sm text-muted">An independent league owner or moderator reviews appeals. Appeals never change poker results or mark money as received.</p>
          <Select value={reason} onChange={setReason} options={[{ value: 'received_not_confirmed', label: 'Paid, but not confirmed' }, { value: 'incorrect_response', label: 'Recipient responded incorrectly' }, { value: 'duplicate_or_invalid', label: 'Duplicate or invalid obligation' }, { value: 'other', label: 'Other' }]} />
          <textarea value={expl} onChange={e => setExpl(e.target.value)} maxLength={2000} rows={4} placeholder="Explain what happened (private to the reviewer)" className="w-full rounded-xl border border-line bg-bg2 p-3 text-fg outline-none" />
          <Button className="w-full" loading={appeal.isPending} onClick={() => appeal.mutate({ p_payment: id, p_reason_code: reason, p_explanation: expl }, { onSuccess: () => setAp(false) })}>Submit appeal</Button>
          {o.league_name === null && <p className="text-xs text-muted">Standalone sessions may have no independent reviewer; your appeal is preserved until one is available.</p>}
        </div>
      </Dialog>
    </div>
  );
}

export function Reviews() {
  const { data, isLoading, error } = useRpc<any[]>('list_review_cases');
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="space-y-4">
      <PageTitle title="Appeal reviews" sub="Cases assigned to you as an independent reviewer." />
      {isLoading ? <Spinner /> : error ? <ErrorBox error={error} /> : data!.length === 0 ? <Empty title="No cases assigned" /> :
        data!.map(c => <Card key={c.id} onClick={() => setOpen(c.id)}><div className="font-medium">Appeal from {c.appellant}</div><div className="text-xs text-muted">{c.status.replace(/_/g, ' ')} · {new Date(c.created_at).toLocaleDateString()}</div></Card>)}
      {open && <CaseDialog id={open} onClose={() => setOpen(null)} />}
      <p className="text-xs text-muted">{RELIABILITY_NOTE}</p>
    </div>
  );
}

function CaseDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const { data: c, error } = useRpc<any>('get_appeal_case', { p_appeal: id });
  const resolve = useAction<any>('resolve_reliability_appeal');
  const [decision, setDecision] = useState('rejected'); const [reason, setReason] = useState('');
  return (
    <Dialog open onClose={onClose} title="Review appeal">
      <ErrorBox error={error || resolve.error} />
      {c && <div className="space-y-3 text-sm">
        <div className="grid grid-cols-2 gap-1"><span className="text-muted">Payment</span><Money cents={c.payment.amount_cents} className="text-right" />
          <span className="text-muted">From → to</span><span className="text-right">{c.payment.sender} → {c.payment.recipient}</span>
          <span className="text-muted">Status</span><span className="text-right">{c.payment.status.replace(/_/g, ' ')}</span>
          <span className="text-muted">Session</span><span className="text-right">{c.payment.session_name}</span></div>
        <div><div className="text-muted">Appellant's explanation</div><div>{c.explanation || '—'}</div></div>
        {c.disputes.map((d: any, i: number) => <div key={i}><div className="text-muted">Recipient's dispute note</div><div>{d.explanation || '—'}</div></div>)}
        <Select value={decision} onChange={setDecision} options={[{ value: 'rejected', label: 'Reject appeal' }, { value: 'approved_exclusion', label: 'Exclude from reliability score' }, { value: 'clarification_requested', label: 'Request clarification' }, { value: 'resolved_by_parties', label: 'Resolved by parties (recipient confirmed)' }]} />
        <Input label="Reason" value={reason} onChange={e => setReason(e.target.value)} maxLength={300} />
        <p className="text-xs text-muted">This decision affects only the reliability evaluation. It never marks money as received.</p>
        <Button className="w-full" loading={resolve.isPending} disabled={reason.trim().length < 3} onClick={() => resolve.mutate({ p_appeal: id, p_decision: decision, p_reason: reason }, { onSuccess: onClose })}>Submit decision</Button>
      </div>}
    </Dialog>
  );
}
