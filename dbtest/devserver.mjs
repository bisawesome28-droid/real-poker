// LOCAL DEVELOPMENT/TEST SHIM ONLY. Emulates the small subset of Supabase Auth + PostgREST that the app uses,
// on top of the real migrations running in embedded Postgres. Not for production: no password hashing, auto-confirms email.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { freshDb } from './harness.mjs';

const t = await freshDb();
const db = t.db;
const passwords = new Map(); // email -> {password, id}
let chain = Promise.resolve();
const locked = (fn) => (chain = chain.then(fn, fn));

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function session(user) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const access_token = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: user.id, email: user.email, role: 'authenticated', exp, aud: 'authenticated' })}.x`;
  return { access_token, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: user.id, user: userJson(user) };
}
const userJson = (u) => ({ id: u.id, email: u.email, aud: 'authenticated', role: 'authenticated', email_confirmed_at: new Date().toISOString(), user_metadata: u.meta ?? {}, app_metadata: {}, created_at: new Date().toISOString() });
function uidFrom(req) {
  const a = req.headers.authorization ?? '';
  try { return JSON.parse(Buffer.from(a.split(' ')[1].split('.')[1], 'base64url').toString()).sub; } catch { return null; }
}
const toParam = (v) => Array.isArray(v) ? (v.every(x => typeof x !== 'object') ? `{${v.join(',')}}` : JSON.stringify(v))
  : v !== null && typeof v === 'object' ? JSON.stringify(v) : v;

async function asUser(uid, sql, params) {
  return locked(async () => {
    await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${uid ?? ''}', false); set role ${uid ? 'authenticated' : 'anon'};`);
    try { return (await db.query(sql, params)).rows; }
    finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`); }
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', '*');
  if (req.method === 'OPTIONS') return res.end();
  let body = ''; for await (const c of req) body += c;
  const json = body ? JSON.parse(body) : {};
  const url = new URL(req.url, 'http://x');
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
  try {
    if (url.pathname === '/auth/v1/signup') {
      if ([...passwords.keys()].includes(json.email)) return send(400, { msg: 'User already registered', error_code: 'user_already_exists' });
      const id = randomUUID();
      await locked(() => db.query(`insert into auth.users(id, email, raw_user_meta_data, email_confirmed_at) values ($1,$2,$3, now())`, [id, json.email, json.data ?? {}]));
      const u = { id, email: json.email, meta: json.data }; passwords.set(json.email, { password: json.password, ...u });
      return send(200, session(u));
    }
    if (url.pathname === '/auth/v1/token') {
      const g = url.searchParams.get('grant_type');
      const u = g === 'password' ? passwords.get(json.email) : [...passwords.values()].find(x => x.id === json.refresh_token);
      if (!u || (g === 'password' && u.password !== json.password)) return send(400, { error: 'invalid_grant', error_description: 'Invalid login credentials', msg: 'Invalid login credentials' });
      return send(200, session(u));
    }
    if (url.pathname === '/auth/v1/user') { const id = uidFrom(req); const u = [...passwords.values()].find(x => x.id === id); return u ? send(200, userJson(u)) : send(401, { msg: 'no user' }); }
    if (url.pathname === '/auth/v1/logout') return send(204);
    if (url.pathname.startsWith('/auth/v1/')) return send(200, {});
    const m = url.pathname.match(/^\/rest\/v1\/rpc\/(\w+)$/);
    if (m) {
      const keys = Object.keys(json);
      const sql = `select public.${m[1]}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
      const rows = await asUser(uidFrom(req), sql, keys.map(k => toParam(json[k])));
      return send(200, rows[0].r ?? null);
    }
    if (url.pathname === '/rest/v1/user_payment_details') {
      const uid = uidFrom(req);
      if (req.method === 'GET') return send(200, await asUser(uid, 'select provider, payment_identifier from user_payment_details order by provider', []));
      if (req.method === 'POST') { const r = Array.isArray(json) ? json[0] : json;
        await asUser(uid, `insert into user_payment_details(user_id, provider, payment_identifier) values ($1,$2,$3) on conflict (user_id, provider) do update set payment_identifier = excluded.payment_identifier, updated_at = now()`, [r.user_id, r.provider, r.payment_identifier]);
        return send(201, []); }
      if (req.method === 'DELETE') { await asUser(uid, 'delete from user_payment_details where provider = $1', [url.searchParams.get('provider')?.replace('eq.', '')]); return send(204); }
    }
    return send(404, { message: 'not found' });
  } catch (e) {
    return send(400, { message: e.message, code: e.code ?? 'P0001' });
  }
});
server.listen(54321, () => console.log('dev shim on :54321'));
