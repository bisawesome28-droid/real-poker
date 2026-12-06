import { freshDb } from './harness.mjs';
const t = await freshDb();
const a = await t.user('alice');
console.log(await t.rpc(a, 'create_league', 'Friday Night', 'blue'));
console.log(await t.rpc(a, 'get_home'));
