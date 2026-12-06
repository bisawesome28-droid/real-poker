import { useEffect, useMemo, useState } from 'react';
import { appUrl } from '../lib/url';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { QRCodeSVG } from 'qrcode.react';
import { CheckCircle2, Clock, Copy, QrCode } from 'lucide-react';
import { newKey, rpc, useAction, useRpc } from '../lib/supabase';
import { useAuth } from '../lib/auth';
import { duration, fmt, toCents } from '../lib/money';
import { MoneyInput } from '../components/MoneyInput';
import { Badge, Button, Card, ConfirmButton, Dialog, Empty, ErrorBox, Input, LinkButton, Money, PageTitle, Section, Segmented, Spinner, Stat } from '../components/ui';

const STATUS_LABEL: Record<string, string> = {
  joined: 'Joined — awaiting initial buy-in', buyin_pending: 'Buy-in pending verification', playing: 'Actively playing',
  cashout_required: 'Cash-out required', cashout_pending: 'Cash-out pending verification', cashout_rejected: 'Cash-out rejected',
  completed: 'Participation completed', left: 'Left',
};
const ENTRY = { buy_in: 'Buy-in', rebuy: 'Rebuy', cash_out: 'Cash-out' } as Record<string, string>;
const ENTRY_STATUS: Record<string, [string, any]> = {
  pending: ['Awaiting verification', 'warn'], awaiting_player: ['Needs your confirmation', 'warn'], verified: ['Verified', 'pos'],
  rejected: ['Rejected', 'neg'], withdrawn: ['Withdrawn', 'muted'],
};

function useNow(ms = 30_000) { const [n, s] = useState(Date.now()); useEffect(() => { const i = setInterval(() => s(Date.now()), ms); return () => clearInterval(i); }, [ms]); return n; }

// Shared submission dialog: one idempotency key per intended submission; the button locks while in flight.
function EntryDialog({ open, onClose, sessionId, kind, title }: { open: boolean; onClose: () => void; sessionId: string; kind: 'buy_in' | 'cash_out'; title: string }) {
  const [dollars, setDollars] = useState(''); const [quarter, setQuarter] = useState(0);
  const [key, setKey] = useState(newKey());
  const submit = useAction<any, any>('submit_entry');
  useEffect(() => { if (open) { setDollars(''); setQuarter(0); setKey(newKey()); submit.reset(); } }, [open]); // eslint-disable-line
  const cents = toCents(dollars || '0', quarter);
  const valid = cents !== null && (kind === 'cash_out' ? dollars !== '' : cents > 0);
  return (
    <Dialog open={open} onClose={onClose} title={title}>
      {submit.isSuccess ? (
        <div className="space-y-4 text-center">
          <Clock className="mx-auto h-10 w-10 text-warn" />
          <div><div className="font-semibold">Submitted {fmt(cents)}</div><div className="text-sm text-muted">Not yet verified. The host must verify it before it counts.</div></div>
          {submit.data?.needs_independent_verifier && <p className="text-sm text-warn">You administer this session, so someone else must verify your entry. Ask the host to designate a verifier or co-administrator.</p>}
          <Button className="w-full" onClick={onClose}>Done</Button>
        </div>
      ) : (
        <div className="space-y-4">
          <MoneyInput dollars={dollars} quarter={quarter} onChange={(d, q) => { setDollars(d); setQuarter(q); }} autoFocus
            label={kind === 'cash_out' ? 'Total value of chips you are cashing out' : 'Chips received'} />
          {kind === 'cash_out' && <p className="text-xs text-muted">$0.00 is allowed if you have no chips left.</p>}
          <ErrorBox error={submit.error} />
          <Button className="w-full" loading={submit.isPending} disabled={!valid}
            onClick={() => submit.mutate({ p_session: sessionId, p_kind: kind, p_amount_cents: cents, p_idempotency_key: key })}>Submit {fmt(cents)} for verification</Button>
        </div>
      )}
    </Dialog>
  );
}

export function QrDialog({ open, onClose, token, name }: { open: boolean; onClose: () => void; token: string; name: string }) {
  const link = appUrl(`/invite/session/${token}`);
  return (
    <Dialog open={open} onClose={onClose} title="Session QR code">
      <div className="flex flex-col items-center gap-4">
        <div className="rounded-2xl bg-white p-4"><QRCodeSVG value={link} size={230} /></div>
        <code data-testid="invite-link" className="max-w-full break-all text-center text-xs text-muted">{link}</code>
        <p className="text-center text-sm text-muted">For {name} only. Stops admitting players once the session closes.</p>
        <Button variant="secondary" className="w-full" onClick={() => navigator.clipboard?.writeText(link)}><Copy className="h-4 w-4" />Copy link</Button>
      </div>
    </Dialog>
  );
}

function PaymentLine({ o }: { o: any }) {
  return (
    <Link to={`/payments/${o.id}`} className="flex items-center justify-between rounded-xl border border-line bg-bg2 p-3">
      <div className="text-sm">{o.direction === 'outgoing' ? `You pay ${o.counterparty_name}` : `${o.counterparty_name} pays you`}<div className="text-xs text-muted">{o.status.replace('_', ' ')}</div></div>
      <Money cents={o.amount_cents} className={`font-semibold ${o.direction === 'outgoing' ? 'text-neg' : 'text-pos'}`} />
    </Link>
  );
}

export function SessionPage() {
  const { id = '' } = useParams();
  const { data: v, isLoading, error } = useRpc<any>('get_session_view', { p_session: id }, { refetchInterval: 15_000 });
  const [dlg, setDlg] = useState<null | 'buy_in' | 'cash_out'>(null);
  const [qr, setQr] = useState(false);
  const now = useNow();
  const join = useAction<any, string>('join_session');
  const corr = useAction<any>('resolve_correction');
  const onb = useAction<any>('respond_proposed_cash_out');
  const withdraw = useAction<any>('withdraw_entry');
  const claim = useAction<any>('claim_session_admin');
  const markSent = useAction<any>('mark_payment_sent');
  const nav = useNavigate();
  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox error={error} />;
  const s = v.session; const me = v.me; const role = v.role;
  const open = s.status === 'open';
  const terminal = s.status === 'finalized' || s.status === 'cancelled';
  const hasOpenInterval = me && ['playing', 'cashout_required', 'cashout_rejected', 'cashout_pending'].includes(me.status);
  const pendingBuy = me?.entries.some((e: any) => e.type !== 'cash_out' && e.status === 'pending');
  const played = me ? me.played_seconds + (me.playing_since ? 0 : 0) : 0;
  const correctionsPending = me?.corrections.filter((c: any) => c.status === 'pending') ?? [];
  const onBehalf = me?.entries.filter((e: any) => e.status === 'awaiting_player') ?? [];
  const unpaidUpfront = me?.entries.filter((e: any) => e.upfront_payment && ['outstanding', 'disputed'].includes(e.upfront_payment.status) && e.status === 'pending') ?? [];
  const err = join.error || corr.error || onb.error || withdraw.error || claim.error || markSent.error;

  return (
    <div className="space-y-6">
      <PageTitle title={s.name} sub={<>{s.league_name ?? 'Standalone'} · Host {s.host_name} · {s.settlement_mode === 'banker' ? 'Banker settlement' : 'Direct settlement'}</>}
        action={<div className="flex gap-2">
          {s.invite_token && <button aria-label="Session QR code" onClick={() => setQr(true)} className="rounded-xl border border-line p-2.5"><QrCode className="h-5 w-5" /></button>}
          {role.is_admin && <LinkButton to={`/session/${id}/host`} variant="secondary">Host</LinkButton>}
          {role.is_verifier && <LinkButton to={`/session/${id}/host`} variant="secondary">Verify</LinkButton>}
        </div>} />
      <ErrorBox error={err} />

      {s.status === 'closing' && me && hasOpenInterval && (
        <Card className="border-warn bg-warn/10"><div className="font-semibold text-warn">The game has ended</div><div className="text-sm text-muted">Count your chips and submit your cash-out.</div></Card>)}

      {!me || !role.is_participant ? (
        <Card className="space-y-3">
          <div className="text-sm text-muted">{terminal ? `This session is ${s.status}.` : `${v.players.length} players in this game.`}</div>
          {open && !role.pending_request && <Button className="w-full" loading={join.isPending} onClick={() => join.mutate({ p_session: id, p_token: null })}>{role.is_admin ? 'Play in this game' : 'Join game'}</Button>}
          {(role.pending_request || join.data === 'pending') && <p className="text-sm text-warn">Waiting for host approval.</p>}
          {role.can_claim_admin && <ConfirmButton label="Help administer this session" title="Become a co-administrator?" confirmLabel="Take on administration"
            body={<p>You'll be able to verify entries and finalize. This counts as your one active game until the session is finalized. The banker identity does not change.</p>}
            onConfirm={() => claim.mutateAsync({ p_session: id })} />}
        </Card>
      ) : (
        <>
          <Card className="space-y-3">
            <div className="flex items-center justify-between"><Badge tone={me.status === 'completed' ? 'pos' : ['cashout_required', 'cashout_rejected'].includes(me.status) ? 'neg' : me.status.includes('pending') ? 'warn' : 'muted'}>{STATUS_LABEL[me.status]}</Badge>
              {me.playing_since && <span className="text-xs text-muted">Playing {duration(Math.floor((now - new Date(me.playing_since).getTime()) / 1000))}</span>}</div>
            <div className="grid grid-cols-2 gap-2"><Stat label="Your verified buy-ins" value={<Money cents={me.verified_buy_ins_cents} />} /><Stat label="Your playing time" value={duration(played)} /></div>
          </Card>

          {!terminal && (
            <div className="grid gap-2">
              {hasOpenInterval && me.status !== 'cashout_pending' && <Button className="min-h-14 text-base" onClick={() => setDlg('cash_out')}>{me.status === 'cashout_rejected' ? 'Re-enter cash-out' : 'Cash out'}</Button>}
              {open && !['cashout_pending'].includes(me.status) && <Button variant={hasOpenInterval ? 'secondary' : 'primary'} className="min-h-12" onClick={() => setDlg('buy_in')}>{hasOpenInterval ? 'Rebuy' : me.status === 'completed' ? 'Rejoin & buy in' : 'Buy in'}</Button>}
              {me.status === 'joined' && !pendingBuy && <ConfirmButton variant="ghost" label="Leave session" title="Leave this session?" confirmLabel="Leave" body={<p>You have no financial activity here, so you can leave freely.</p>} onConfirm={async () => { await rpc('leave_session', { p_session: id }); nav('/play'); }} />}
            </div>)}

          {unpaidUpfront.length > 0 && (
            <Section title="Pay the banker">
              {unpaidUpfront.map((e: any) => (
                <Card key={e.id} className="flex items-center justify-between gap-3">
                  <div className="text-sm">Send <Money cents={e.amount_cents} className="font-semibold" /> to {s.host_name}, then confirm here.<div className="text-xs text-muted">The banker must confirm receipt before your buy-in is verified.</div></div>
                  <div className="flex shrink-0 flex-col gap-1"><LinkButton to={`/payments/${e.upfront_payment.id}`} variant="secondary">Details</LinkButton>
                    <Button loading={markSent.isPending} onClick={() => markSent.mutate({ p_payment: e.upfront_payment.id })}>I paid</Button></div>
                </Card>))}
            </Section>)}

          {(correctionsPending.length > 0 || onBehalf.length > 0) && (
            <Section title="Needs your response">
              {correctionsPending.map((c: any) => (
                <Card key={c.id} className="space-y-3 border-warn/50">
                  <div className="text-sm"><span className="font-semibold">{c.proposed_by}</span> proposes changing your {ENTRY[c.entry_type].toLowerCase()} from <Money cents={c.from_cents} /> to <Money cents={c.to_cents} className="font-semibold" />.</div>
                  <div className="text-sm text-muted">Reason: {c.reason}</div>
                  <div className="flex gap-2"><Button variant="secondary" className="flex-1" onClick={() => corr.mutate({ p_correction: c.id, p_approve: false })}>Reject</Button><Button className="flex-1" onClick={() => corr.mutate({ p_correction: c.id, p_approve: true })}>Approve</Button></div>
                </Card>))}
              {onBehalf.map((e: any) => (
                <Card key={e.id} className="space-y-3 border-warn/50">
                  <div className="text-sm">The host recorded your cash-out as <Money cents={e.amount_cents} className="font-semibold" />. Is that the value of your chips?</div>
                  <div className="flex gap-2"><Button variant="secondary" className="flex-1" onClick={() => onb.mutate({ p_entry: e.id, p_accept: false })}>No, reject</Button><Button className="flex-1" onClick={() => onb.mutate({ p_entry: e.id, p_accept: true })}>Confirm</Button></div>
                </Card>))}
            </Section>)}

          {me.result && (
            <Section title="Final result">
              <Card className="space-y-3">
                <div className="text-center"><div className="text-xs text-muted">Your adjusted result</div><Money cents={me.result.net_result_cents} signed className="text-3xl font-bold" /></div>
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div className="text-muted">Buy-ins</div><div className="text-right"><Money cents={me.result.total_buy_ins_cents} /></div>
                  <div className="text-muted">Cash-outs</div><div className="text-right"><Money cents={me.result.total_cash_outs_cents} /></div>
                  <div className="text-muted">Discrepancy adjustment</div><div className="text-right"><Money cents={me.result.adjustment_cents} signed /></div>
                  <div className="text-muted">Time played</div><div className="text-right">{duration(me.result.playing_duration_seconds)}</div>
                </div>
                {s.session_type === 'standalone' && <p className="text-xs text-muted">Standalone sessions don't count toward long-term poker statistics.</p>}
              </Card>
              {me.obligations.filter((o: any) => o.category !== 'banker_upfront_buy_in').length > 0
                ? <div className="space-y-2">{me.obligations.filter((o: any) => o.category !== 'banker_upfront_buy_in').map((o: any) => <PaymentLine key={o.id} o={o} />)}</div>
                : <p className="text-sm text-muted">No settlement payments for you.</p>}
            </Section>)}

          <Section title="Your entries">
            {me.entries.length === 0 ? <p className="text-sm text-muted">No buy-ins yet.</p> : (
              <div className="divide-y divide-line rounded-2xl border border-line bg-card">
                {me.entries.map((e: any) => (
                  <div key={e.id} className="flex items-center gap-3 p-3">
                    <div className="flex-1"><div className="text-sm font-medium">{ENTRY[e.type]} <Money cents={e.amount_cents} />{e.amount_cents !== e.original_amount_cents && <span className="text-xs text-muted"> (orig. {fmt(e.original_amount_cents)})</span>}</div>
                      <div className="text-xs text-muted">{new Date(e.submitted_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}{e.rejection_reason && ` · ${e.rejection_reason}`}</div></div>
                    <Badge tone={ENTRY_STATUS[e.status][1]}>{ENTRY_STATUS[e.status][0]}</Badge>
                    {e.status === 'pending' && !e.on_behalf && <Button variant="ghost" className="text-xs" onClick={() => withdraw.mutate({ p_entry: e.id })}>Withdraw</Button>}
                  </div>))}
              </div>)}
          </Section>
        </>
      )}

      <Section title={`Players (${v.players.length})`}>
        <div className="flex flex-wrap gap-2">{v.players.map((p: any) => <span key={p.participant_id} className="rounded-full border border-line px-3 py-1 text-sm">{p.display_name}{p.done && ' ✓'}</span>)}</div>
        <p className="text-xs text-muted">Other players' buy-ins and cash-outs are private during the game.</p>
      </Section>

      <EntryDialog open={dlg !== null} onClose={() => setDlg(null)} sessionId={id} kind={dlg ?? 'buy_in'} title={dlg === 'cash_out' ? 'Cash out' : 'Buy in'} />
      {s.invite_token && <QrDialog open={qr} onClose={() => setQr(false)} token={s.invite_token} name={s.name} />}
    </div>
  );
}

// ---------------------------------------------------------------- host
export function HostPage() {
  const { id = '' } = useParams();
  const { data: v, isLoading, error, refetch } = useRpc<any>('get_session_view', { p_session: id }, { refetchInterval: 10_000 });
  const [qr, setQr] = useState(false);
  const [reject, setReject] = useState<any>(null);
  const [correct, setCorrect] = useState<any>(null);
  const [onBehalf, setOnBehalf] = useState<any>(null);
  const now = useNow();
  const verify = useAction<any>('verify_entry');
  const req = useAction<any>('resolve_session_request');
  const adm = useAction<any>('set_session_admission');
  const ext = useAction<any>('extend_session');
  const confirmRecv = useAction<any>('confirm_payment_received');
  const verifier = useAction<any>('add_session_verifier');
  const wcorr = useAction<any>('withdraw_correction');
  const nav = useNavigate();
  const myId = useAuth().session?.user.id;
  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox error={error} />;
  const s = v.session;
  const A = v.admin; const queue = A?.queue ?? v.verifier?.queue ?? [];
  if (!A && !v.verifier) return <Empty title="You don't administer this session" />;
  const err = verify.error || req.error || adm.error || ext.error || confirmRecv.error || verifier.error || wcorr.error;
  const elapsed = s.started_at ? Math.floor((now - new Date(s.started_at).getTime()) / 1000) : 0;
  const parts: any[] = A?.participants ?? [];
  const isBanker = s.banker_id && v.role.is_host;
  const terminal = ['finalized', 'cancelled'].includes(s.status);

  return (
    <div className="space-y-6">
      <PageTitle title={s.name} sub={<>{s.league_name ?? 'Standalone'} · <span className="capitalize">{s.status}</span> · {s.settlement_mode === 'banker' ? `Banker: ${s.host_name}` : 'Direct settlement'}</>}
        action={<div className="flex gap-2">{s.invite_token && <button aria-label="Session QR code" onClick={() => setQr(true)} className="rounded-xl border border-line p-2.5"><QrCode className="h-5 w-5" /></button>}<LinkButton to={`/session/${id}`} variant="secondary">Player view</LinkButton></div>} />
      <ErrorBox error={err} />

      {A && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label="Duration" value={s.started_at ? duration(s.playing_ended_at && s.status !== 'open' ? Math.floor((new Date(s.playing_ended_at).getTime() - new Date(s.started_at).getTime()) / 1000) : elapsed) : 'Lobby'} sub={s.status === 'open' && s.scheduled_close_at ? `Auto-closes ${new Date(s.scheduled_close_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : undefined} />
          <Stat label="Players" value={parts.length} sub={`${parts.filter(p => ['playing', 'cashout_required', 'cashout_pending', 'cashout_rejected'].includes(p.status)).length} active · ${parts.filter(p => p.status === 'completed').length} done`} />
          <Stat label="Verified buy-ins" value={<Money cents={A.totals.verified_buy_ins_cents} />} />
          <Stat label="Verified cash-outs" value={<Money cents={A.totals.verified_cash_outs_cents} />} />
        </div>)}

      {A && s.status === 'open' && (
        <Card className="space-y-3">
          <Segmented value={s.admission_mode} onChange={(m: string) => adm.mutate({ p_session: id, p_mode: m })} options={[{ value: 'auto', label: 'Auto join' }, { value: 'approval', label: 'Approval' }]} />
          <div className="grid grid-cols-2 gap-2">
            <Button variant="secondary" loading={ext.isPending} onClick={() => ext.mutate({ p_session: id })}>Extend 2 hours</Button>
            <ConfirmButton label="End session" title="End the game?" confirmLabel="End game & request cash-outs"
              body={<p>New players and buy-ins stop. Everyone still playing is asked to submit a cash-out. Nothing is finalized yet.</p>}
              onConfirm={() => rpc('end_session', { p_session: id }).then(() => refetch())} />
          </div>
        </Card>)}

      {A?.join_requests.length > 0 && (
        <Section title="Join requests">{A.join_requests.map((r: any) => (
          <Card key={r.id} className="flex items-center gap-2"><span className="flex-1 font-medium">{r.display_name}</span>
            <Button variant="secondary" onClick={() => req.mutate({ p_request: r.id, p_approve: false })}>Decline</Button><Button onClick={() => req.mutate({ p_request: r.id, p_approve: true })}>Admit</Button></Card>))}
        </Section>)}

      <Section title={`Verification queue (${queue.length})`}>
        {queue.length === 0 ? <p className="text-sm text-muted">Nothing waiting.</p> : queue.map((e: any) => {
          const needsFunding = s.settlement_mode === 'banker' && e.type !== 'cash_out' && e.upfront_status && e.upfront_status !== 'confirmed_received';
          return (
            <Card key={e.id} className="space-y-3">
              <div className="flex items-center justify-between"><div><div className="font-semibold">{e.display_name}</div><div className="text-xs text-muted">{ENTRY[e.type]}</div></div><Money cents={e.amount_cents} className="text-xl font-semibold" /></div>
              {needsFunding && <div className="rounded-xl bg-warn/10 p-2 text-xs text-warn">Upfront payment {e.upfront_status.replace('_', ' ')}. The banker must confirm receipt first.
                {e.upfront_id && isBanker && <Button variant="secondary" className="mt-2 w-full" onClick={() => confirmRecv.mutate({ p_payment: e.upfront_id })}>I received {fmt(e.amount_cents)}</Button>}</div>}
              {!e.can_verify ? <p className="text-xs text-muted">You can't verify your own entry — another administrator or designated verifier must.</p> : (
                <div className="flex gap-2"><Button variant="secondary" className="flex-1" onClick={() => setReject(e)}>Reject</Button>
                  <Button variant="success" className="flex-1" disabled={needsFunding} loading={verify.isPending && verify.variables?.p_entry === e.id}
                    onClick={() => verify.mutate({ p_entry: e.id, p_expected_version: e.version, p_approve: true, p_reason: null })}><CheckCircle2 className="h-4 w-4" />Verify {fmt(e.amount_cents)}</Button></div>)}
            </Card>);
        })}
      </Section>

      {A?.awaiting_player.length > 0 && <Section title="Awaiting player confirmation">{A.awaiting_player.map((e: any) => <Card key={e.id} className="flex justify-between text-sm"><span>{e.display_name} — proposed cash-out</span><Money cents={e.amount_cents} /></Card>)}</Section>}
      {A?.corrections.length > 0 && <Section title="Pending corrections">{A.corrections.map((c: any) => (
        <Card key={c.id} className="flex items-center gap-2 text-sm"><span className="flex-1">{c.display_name}: {fmt(c.from_cents)} → {fmt(c.to_cents)}<span className="block text-xs text-muted">{c.reason}</span></span>{c.mine && <Button variant="ghost" onClick={() => wcorr.mutate({ p_correction: c.id })}>Withdraw</Button>}</Card>))}</Section>}

      {A && <Section title="Players">
        <div className="space-y-2">{parts.map(p => (
          <Card key={p.participant_id} className="space-y-2">
            <div className="flex items-center justify-between"><div><div className="font-semibold">{p.display_name}{p.is_admin && <span className="ml-1 text-xs text-muted">admin</span>}{p.is_verifier && <span className="ml-1 text-xs text-muted">verifier</span>}</div><div className="text-xs text-muted">{STATUS_LABEL[p.status]} · {duration(p.played_seconds)}</div></div>
              <div className="text-right text-sm"><div>In <Money cents={p.verified_buy_ins_cents} />{Number(p.pending_buy_ins_cents) > 0 && <span className="text-warn"> +{fmt(p.pending_buy_ins_cents)}?</span>}</div><div className="text-muted">Out <Money cents={p.verified_cash_outs_cents} /></div></div></div>
            {!terminal && <div className="flex flex-wrap gap-2">
              {p.entries.some((e: any) => e.status === 'verified') && p.user_id !== myId && <Button variant="ghost" className="text-xs" onClick={() => setCorrect(p)}>Propose correction</Button>}
              {['playing', 'cashout_required', 'cashout_rejected'].includes(p.status) && <Button variant="ghost" className="text-xs" onClick={() => setOnBehalf(p)}>Record missing cash-out</Button>}
              {!p.is_admin && !p.is_verifier && v.role.is_host && <Button variant="ghost" className="text-xs" onClick={() => verifier.mutate({ p_session: id, p_user: p.user_id })}>Make host-entry verifier</Button>}
            </div>}
          </Card>))}
          {parts.length === 0 && <p className="text-sm text-muted">Share the QR code so players can join.</p>}</div>
      </Section>}

      {A && ['closing', 'reconciliation', 'finalized'].includes(s.status) && <Reconcile v={v} />}

      {A && v.role.is_host && ['draft', 'open', 'closing'].includes(s.status) && (
        <div className="border-t border-line pt-6">
          <ConfirmButton variant="danger" label="Cancel session" title="Cancel this session?" confirmLabel="Cancel session" confirmVariant="danger"
            body={<p>Only possible when no buy-in or cash-out has been verified and no upfront payment was reported. Pending submissions are rejected. A minimal record is kept.</p>}
            onConfirm={async () => { await rpc('cancel_session', { p_session: id }); nav('/play'); }} />
        </div>)}

      <RejectDialog entry={reject} onClose={() => setReject(null)} />
      <CorrectionDialog p={correct} onClose={() => setCorrect(null)} />
      <OnBehalfDialog p={onBehalf} onClose={() => setOnBehalf(null)} />
      {s.invite_token && <QrDialog open={qr} onClose={() => setQr(false)} token={s.invite_token} name={s.name} />}
    </div>
  );
}

function RejectDialog({ entry, onClose }: { entry: any; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const verify = useAction<any>('verify_entry');
  useEffect(() => { setReason(''); verify.reset(); }, [entry]); // eslint-disable-line
  return (
    <Dialog open={!!entry} onClose={onClose} title="Reject submission">
      {entry && <div className="space-y-4">
        <p className="text-sm text-muted">{entry.display_name}'s {ENTRY[entry.type].toLowerCase()} of {fmt(entry.amount_cents)}. You can't change their amount — tell them what to fix.</p>
        <Input label="Reason" value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. I counted $40 in chips" maxLength={200} />
        <ErrorBox error={verify.error} />
        <Button variant="danger" className="w-full" loading={verify.isPending} disabled={reason.trim().length < 3}
          onClick={() => verify.mutate({ p_entry: entry.id, p_expected_version: entry.version, p_approve: false, p_reason: reason }, { onSuccess: onClose })}>Reject</Button>
      </div>}
    </Dialog>
  );
}

function CorrectionDialog({ p, onClose }: { p: any; onClose: () => void }) {
  const verified = useMemo(() => (p?.entries ?? []).filter((e: any) => e.status === 'verified'), [p]);
  const [entryId, setEntryId] = useState(''); const [dollars, setDollars] = useState(''); const [q, setQ] = useState(0); const [reason, setReason] = useState('');
  const act = useAction<any>('propose_correction');
  useEffect(() => { setEntryId(verified[0]?.id ?? ''); setDollars(''); setQ(0); setReason(''); act.reset(); }, [p]); // eslint-disable-line
  const e = verified.find((x: any) => x.id === entryId);
  const cents = toCents(dollars || '0', q);
  return (
    <Dialog open={!!p} onClose={onClose} title={`Correct ${p?.display_name ?? ''}'s entry`}>
      {p && <div className="space-y-4">
        <div className="space-y-1">{verified.map((x: any) => (
          <label key={x.id} className={`flex items-center justify-between rounded-xl border p-3 text-sm ${entryId === x.id ? 'border-brand' : 'border-line'}`}>
            <span><input type="radio" className="mr-2" checked={entryId === x.id} onChange={() => setEntryId(x.id)} />{ENTRY[x.type]}</span><Money cents={x.amount_cents} /></label>))}</div>
        <MoneyInput label="Correct amount" dollars={dollars} quarter={q} onChange={(d, qq) => { setDollars(d); setQ(qq); }} />
        <Input label="Reason (shown to the player)" value={reason} onChange={ev => setReason(ev.target.value)} maxLength={300} />
        <p className="text-xs text-muted">The player must approve. The original amount stays in effect until then and remains in the audit history.</p>
        <ErrorBox error={act.error} />
        <Button className="w-full" loading={act.isPending} disabled={!e || cents === null || dollars === '' || reason.trim().length < 3}
          onClick={() => act.mutate({ p_entry: e.id, p_expected_version: e.version, p_amount_cents: cents, p_reason: reason }, { onSuccess: onClose })}>Send correction to player</Button>
      </div>}
    </Dialog>
  );
}

function OnBehalfDialog({ p, onClose }: { p: any; onClose: () => void }) {
  const [dollars, setDollars] = useState(''); const [q, setQ] = useState(0); const [key, setKey] = useState(newKey());
  const act = useAction<any>('propose_cash_out_for_player');
  useEffect(() => { setDollars(''); setQ(0); setKey(newKey()); act.reset(); }, [p]); // eslint-disable-line
  const cents = toCents(dollars || '0', q);
  return (
    <Dialog open={!!p} onClose={onClose} title={`Record ${p?.display_name ?? ''}'s cash-out`}>
      {p && <div className="space-y-4">
        <p className="text-sm text-muted">Use this only when the player didn't submit one. They must confirm the amount before it counts — missing cash-outs are never assumed to be $0.</p>
        <MoneyInput dollars={dollars} quarter={q} onChange={(d, qq) => { setDollars(d); setQ(qq); }} />
        <ErrorBox error={act.error} />
        <Button className="w-full" loading={act.isPending} disabled={cents === null || dollars === ''}
          onClick={() => act.mutate({ p_participant: p.participant_id, p_amount_cents: cents, p_idempotency_key: key }, { onSuccess: onClose })}>Send to player for confirmation</Button>
      </div>}
    </Dialog>
  );
}

function Reconcile({ v }: { v: any }) {
  const A = v.admin; const s = v.session; const done = s.status === 'finalized';
  const gen = useAction<any, any>('generate_reconciliation');
  const r = done || (A.reconciliation?.status === 'proposed' && A.reconciliation.version === A.financial_version) ? A.reconciliation : gen.data?.reconciliation;
  const blockers: string[] = done ? [] : gen.data?.blockers ?? A.blockers;
  const D = r ? Number(r.discrepancy_cents) : 0;
  return (
    <Section title={done ? 'Final results' : 'Reconciliation & finalization'}>
      {done && <Badge tone="pos">Finalized {new Date(s.finalized_at).toLocaleString()} · permanently locked</Badge>}
      {blockers.length > 0 && <Card className="space-y-1 border-warn/50"><div className="font-semibold text-warn">Before finalizing</div>{blockers.map((b, i) => <div key={i} className="text-sm text-muted">• {b}</div>)}</Card>}
      {!r ? <Button className="w-full" disabled={blockers.length > 0} loading={gen.isPending} onClick={() => gen.mutate({ p_session: s.id })}>Review reconciliation</Button> : (
        <Card className="space-y-4">
          <div className="grid grid-cols-2 gap-2 text-sm">
            <div className="text-muted">Total verified buy-ins</div><div className="text-right"><Money cents={r.total_buy_ins_cents} /></div>
            <div className="text-muted">Total verified cash-outs</div><div className="text-right"><Money cents={r.total_cash_outs_cents} /></div>
            <div className="text-muted">Players</div><div className="text-right">{r.participant_count}</div>
          </div>
          {done ? null : D === 0 ? <div className="rounded-xl bg-pos/10 p-3 text-sm text-pos">Balanced — no adjustment needed.</div> : (
            <div className="rounded-xl border border-warn/50 bg-warn/10 p-3 text-sm">
              <div className="font-semibold text-warn">Discrepancy of {fmt(Math.abs(D))}</div>
              <div className="text-muted">Cash-outs are {D > 0 ? 'lower' : 'higher'} than buy-ins. If you accept, every player's result {D > 0 ? 'increases' : 'decreases'} by an equal share ({fmt(Math.floor(Math.abs(D) / r.participant_count))}{Math.abs(D) % r.participant_count ? `, ${Math.abs(D) % r.participant_count} player(s) get one extra cent, chosen at random` : ''}). Prefer correcting entries if you can find the error.</div>
            </div>)}
          <div className="divide-y divide-line rounded-xl border border-line">
            <div className="grid grid-cols-4 gap-1 p-2 text-[11px] text-muted"><span>Player</span><span className="text-right">In / Out</span><span className="text-right">Adj.</span><span className="text-right">P&L</span></div>
            {r.players.map((p: any) => (
              <div key={p.participant_id} className="grid grid-cols-4 gap-1 p-2 text-sm">
                <span className="truncate">{p.display_name}</span>
                <span className="text-right text-xs tabular text-muted">{fmt(p.buy_ins_cents)}<br />{fmt(p.cash_outs_cents)}</span>
                <span className="text-right tabular"><Money cents={p.adjustment_cents} signed className="text-xs" /></span>
                <span className="text-right font-semibold"><Money cents={p.net_cents} signed /></span>
              </div>))}
          </div>
          <p className="text-xs text-muted">{s.settlement_mode === 'banker' ? 'The banker will owe each player their adjusted cash-out (buy-ins were paid upfront).' : 'Losing players will be matched with winning players to settle directly.'}</p>
          {!done && <ConfirmButton className="w-full" variant="primary" label="Finalize session" title="Finalize permanently?" confirmLabel="Finalize"
            body={<><p className="text-fg">Finalizing this session permanently locks all buy-ins, cash-outs, financial adjustments and player results. These records cannot be changed afterward.</p>
              {D !== 0 && <p>You are accepting the {fmt(Math.abs(D))} discrepancy adjustment shown above.</p>}</>}
            onConfirm={() => rpc('finalize_session', { p_session: s.id, p_reconciliation: r.id })} />}
        </Card>)}
      <ErrorBox error={gen.error} />
    </Section>
  );
}
