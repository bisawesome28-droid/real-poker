import { useEffect, useState, type FormEvent } from 'react';
import { appUrl } from '../lib/url';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { ShieldCheck, Receipt, Users } from 'lucide-react';
import { supabase, rpc, configured } from '../lib/supabase';
import { safeNext, useAuth } from '../lib/auth';
import { Wordmark } from '../components/Brand';
import { Button, Card, ErrorBox, Input, LinkButton } from '../components/ui';

function AuthFrame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="safe-top mx-auto flex min-h-screen max-w-sm flex-col justify-center px-5 py-10">
      <Link to="/" className="mb-8"><Wordmark tagline /></Link>
      <h1 className="mb-5 text-xl font-bold">{title}</h1>
      {!configured && <div className="mb-4"><ErrorBox error="Backend not configured: set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY." /></div>}
      {children}
      <p className="mt-8 text-center text-xs text-muted"><Link to="/legal" className="underline">Terms & privacy</Link></p>
    </div>
  );
}

export function Landing() {
  const { session } = useAuth();
  if (session) return <Navigate to="/home" replace />;
  return (
    <div className="safe-top mx-auto max-w-3xl px-5 py-10">
      <div className="flex items-center justify-between"><Wordmark /><LinkButton to="/login" variant="ghost">Sign in</LinkButton></div>
      <div className="py-16">
        <h1 className="text-4xl font-bold leading-tight tracking-tight sm:text-5xl">Home games made easy.</h1>
        <p className="mt-4 max-w-xl text-lg text-muted">Track buy-ins and cash-outs, reconcile every cent, and know exactly who owes whom — without spreadsheets or group-chat math.</p>
        <div className="mt-8 flex gap-3"><LinkButton to="/register">Create account</LinkButton><LinkButton to="/login" variant="secondary">Sign in</LinkButton></div>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {[{ i: Receipt, t: 'Verified entries', d: 'Every buy-in and cash-out is confirmed by the host.' },
          { i: ShieldCheck, t: 'Private by default', d: 'Your results stay yours unless you choose to share.' },
          { i: Users, t: 'Leagues & one-offs', d: 'Permanent leagues with stats, or a single night.' }].map(f => (
          <Card key={f.t}><f.i className="h-5 w-5 text-brand" /><div className="mt-3 font-semibold">{f.t}</div><div className="mt-1 text-sm text-muted">{f.d}</div></Card>
        ))}
      </div>
      <p className="mt-10 text-xs text-muted">Real Poker is a recordkeeping tool. It does not host games, accept wagers, hold money or move funds.</p>
    </div>
  );
}

export function Login() {
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));
  const { session } = useAuth();
  const nav = useNavigate();
  const [email, setEmail] = useState(''); const [password, setPassword] = useState('');
  const [err, setErr] = useState<unknown>(null); const [busy, setBusy] = useState(false);
  if (session) return <Navigate to={next} replace />;
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setErr(null);
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    setBusy(false);
    if (error) setErr(error.message.includes('confirm') ? 'Please verify your email first — check your inbox.' : error.message); else nav(next, { replace: true });
  }
  return (
    <AuthFrame title="Sign in">
      <form onSubmit={submit} className="space-y-4">
        <Input label="Email" type="email" autoComplete="email" required value={email} onChange={e => setEmail(e.target.value)} />
        <Input label="Password" type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} />
        <ErrorBox error={err} />
        <Button className="w-full" loading={busy}>Sign in</Button>
      </form>
      <div className="mt-4 flex justify-between text-sm text-muted">
        <Link to={`/register?next=${encodeURIComponent(next)}`} className="hover:text-fg">Create account</Link>
        <Link to="/forgot-password" className="hover:text-fg">Forgot password?</Link>
      </div>
    </AuthFrame>
  );
}

export function Register() {
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));
  const [f, setF] = useState({ username: '', display: '', email: '', password: '' });
  const [avail, setAvail] = useState<boolean | null>(null);
  const [err, setErr] = useState<unknown>(null); const [busy, setBusy] = useState(false); const [sent, setSent] = useState(false);
  const { session } = useAuth();
  useEffect(() => {
    setAvail(null);
    if (!/^[A-Za-z0-9_]{3,20}$/.test(f.username)) return;
    const t = setTimeout(() => rpc<boolean>('username_available', { p_username: f.username }).then(setAvail).catch(() => {}), 350);
    return () => clearTimeout(t);
  }, [f.username]);
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr(null);
    if (!/^[A-Za-z0-9_]{3,20}$/.test(f.username)) return setErr('Username: 3-20 letters, numbers or underscores.');
    if (f.password.length < 8) return setErr('Use at least 8 characters for your password.');
    setBusy(true);
    const { data, error } = await supabase.auth.signUp({ email: f.email, password: f.password, options: {
      data: { username: f.username, display_name: f.display.trim() || f.username },
      emailRedirectTo: appUrl(`/login?next=${encodeURIComponent(next)}`) } });
    setBusy(false);
    if (error) return setErr(error.message);
    if (!data.session) setSent(true);
  }
  if (session) return <Navigate to={next} replace />;
  if (sent) return (
    <AuthFrame title="Check your email">
      <p className="text-muted">We sent a verification link to <span className="text-fg">{f.email}</span>. Open it on this device to continue{next !== '/home' ? ' to your invitation' : ''}.</p>
      <LinkButton to={`/login?next=${encodeURIComponent(next)}`} variant="secondary" className="mt-6 w-full">Back to sign in</LinkButton>
    </AuthFrame>
  );
  return (
    <AuthFrame title="Create your account">
      <form onSubmit={submit} className="space-y-4">
        <Input label="Username" autoComplete="username" required value={f.username} maxLength={20}
          onChange={e => setF({ ...f, username: e.target.value.trim() })}
          hint={avail === false ? 'That username is taken or not allowed.' : avail ? 'Available' : '3-20 letters, numbers or underscores'} />
        <Input label="Display name" required maxLength={40} value={f.display} onChange={e => setF({ ...f, display: e.target.value })} />
        <Input label="Email" type="email" autoComplete="email" required value={f.email} onChange={e => setF({ ...f, email: e.target.value })} />
        <Input label="Password" type="password" autoComplete="new-password" required minLength={8} value={f.password} onChange={e => setF({ ...f, password: e.target.value })} />
        <ErrorBox error={err} />
        <Button className="w-full" loading={busy} disabled={avail === false}>Create account</Button>
      </form>
      <p className="mt-4 text-sm text-muted">Already have one? <Link className="text-fg underline" to={`/login?next=${encodeURIComponent(next)}`}>Sign in</Link></p>
    </AuthFrame>
  );
}

export function ForgotPassword() {
  const [email, setEmail] = useState(''); const [done, setDone] = useState(false); const [err, setErr] = useState<unknown>(null);
  return (
    <AuthFrame title="Reset password">
      {done ? <p className="text-muted">If an account exists for that email, a reset link is on its way.</p> : (
        <form className="space-y-4" onSubmit={async e => { e.preventDefault();
          const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: appUrl('/update-password') });
          error ? setErr(error.message) : setDone(true); }}>
          <Input label="Email" type="email" required value={email} onChange={e => setEmail(e.target.value)} />
          <ErrorBox error={err} /><Button className="w-full">Send reset link</Button>
        </form>)}
    </AuthFrame>
  );
}

export function UpdatePassword() {
  const [pw, setPw] = useState(''); const [msg, setMsg] = useState(''); const [err, setErr] = useState<unknown>(null);
  return (
    <AuthFrame title="Choose a new password">
      <form className="space-y-4" onSubmit={async e => { e.preventDefault();
        if (pw.length < 8) return setErr('Use at least 8 characters.');
        const { error } = await supabase.auth.updateUser({ password: pw });
        error ? setErr(error.message) : setMsg('Password updated.'); }}>
        <Input label="New password" type="password" autoComplete="new-password" value={pw} onChange={e => setPw(e.target.value)} />
        <ErrorBox error={err} />{msg && <p className="text-sm text-pos">{msg}</p>}
        <Button className="w-full">Update password</Button>
      </form>
      {msg && <LinkButton to="/home" variant="secondary" className="mt-4 w-full">Continue</LinkButton>}
    </AuthFrame>
  );
}

export function Legal() {
  return (
    <AuthFrame title="Terms & privacy (draft)">
      <div className="space-y-3 text-sm text-muted">
        <p className="text-warn">Placeholder text. Not reviewed by a lawyer. Required legal, age, jurisdiction and provider-policy reviews must be completed before any public real-money use.</p>
        <p>Real Poker records in-person poker results and payment obligations reported by its users. It does not host gameplay, accept wagers, hold or transfer money, or verify external payments.</p>
        <p>Your personal poker statistics are private by default. League financial charts include only players who opt in, in leagues that enable sharing. Payment amounts and payment contacts are visible only to the parties of each obligation.</p>
        <p>Finalized session records are permanent. Account deletion anonymizes your profile while retaining records needed by other users.</p>
      </div>
    </AuthFrame>
  );
}
