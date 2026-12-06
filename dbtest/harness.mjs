// Test harness: runs the real migrations on an embedded PostgreSQL 16 (PGlite) and
// executes RPCs as distinct authenticated users with RLS enforced.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'supabase');

export async function freshDb() {
  const db = await PGlite.create();
  await db.exec(readFileSync(path.join(root, 'tests', 'auth_stub.sql'), 'utf8'));
  for (const f of readdirSync(path.join(root, 'migrations')).sort()) {
    try { await db.exec(readFileSync(path.join(root, 'migrations', f), 'utf8')); }
    catch (e) { throw new Error(`Migration ${f} failed: ${e.message}`); }
  }
  const api = {
    db,
    async user(name, { verified = true } = {}) {
      const id = randomUUID();
      await db.query(`insert into auth.users(id, email, raw_user_meta_data, email_confirmed_at) values ($1,$2,$3,$4)`,
        [id, `${name}@test.local`, { username: name.padEnd(3, '_'), display_name: name[0].toUpperCase() + name.slice(1) }, verified ? new Date() : null]);
      return id;
    },
    async as(uid, sql, params = []) {
      await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${uid ?? ''}', false); set role authenticated;`);
      try { return (await db.query(sql, params)).rows; }
      finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`); }
    },
    async rpc(uid, fn, ...args) {
      const ph = args.map((_, i) => `$${i + 1}`).join(',');
      const rows = await api.as(uid, `select public.${fn}(${ph}) as r`, args);
      return rows[0].r;
    },
    async rpcErr(uid, fn, ...args) {
      try { await api.rpc(uid, fn, ...args); } catch (e) { return e.message; }
      throw new Error(`expected ${fn} to fail`);
    },
    async sql(q, params = []) { return (await db.query(q, params)).rows; },
    key: () => randomUUID(),
  };
  return api;
}
