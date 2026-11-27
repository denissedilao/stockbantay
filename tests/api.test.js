const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const PORT = 3900 + Math.floor(Math.random() * 90);
const DATA = path.join(os.tmpdir(), 'sb-test-' + process.pid + '.json');
const BASE = 'http://127.0.0.1:' + PORT;
let proc, owner, staff;
async function call(method, p, body, token) {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
before(async () => {
  try { fs.unlinkSync(DATA); } catch {}
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DATA_FILE: DATA, OWNER_PASSWORD: 'owner123', STAFF_PASSWORD: 'staff123' }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  owner = (await call('POST', '/api/login', { role: 'owner', username: 'owner', password: 'owner123' })).data.token;
  staff = (await call('POST', '/api/login', { role: 'staff', username: 'staff', password: 'staff123' })).data.token;
});
after(() => { proc.kill(); try { fs.unlinkSync(DATA); } catch {} });

test('valid login returns a token and role', () => { assert.ok(owner); assert.ok(staff); });
test('wrong password returns 401', async () => { assert.strictEqual((await call('POST', '/api/login', { role: 'owner', username: 'owner', password: 'nope' })).status, 401); });
test('protected route without token returns 401', async () => { assert.strictEqual((await call('GET', '/api/state')).status, 401); });
test('home data shows LPG Gas as out of stock (interview problem)', async () => {
  const { data } = await call('GET', '/api/state', null, staff);
  assert.strictEqual(data.items.find(i => i.n === 'LPG Gas').s, 'Out of stock');
});
test('saving a count below the minimum gives status Low and a reminder', async () => {
  const r = await call('PUT', '/api/items/3', { c: 1 }, staff); assert.strictEqual(r.status, 200); assert.strictEqual(r.data.item.s, 'Low');
  const rem = await call('GET', '/api/reminders', null, staff); assert.ok(rem.data.reminders.some(x => x.ingredient_id === 3 && !x.is_resolved));
});
test('saving a count of 0 gives Out of stock; a negative count is rejected', async () => {
  assert.strictEqual((await call('PUT', '/api/items/4', { c: 0 }, staff)).data.item.s, 'Out of stock');
  assert.strictEqual((await call('PUT', '/api/items/4', { c: -2 }, staff)).status, 400);
});
test('staff cannot add items or change the minimum (403)', async () => {
  assert.strictEqual((await call('POST', '/api/items', { n: 'Tea', u: 'kg', c: 1, m: 1 }, staff)).status, 403);
  assert.strictEqual((await call('PUT', '/api/items/2', { c: 4, m: 99 }, staff)).status, 403);
});
test('owner adds an ingredient with validation', async () => {
  assert.strictEqual((await call('POST', '/api/items', { n: 'Tea', u: 'kg' }, owner)).status, 400);
  assert.strictEqual((await call('POST', '/api/items', { n: 'Tea', u: 'kg', c: 5, m: 2 }, owner)).status, 201);
});
test('review marks the alert as reviewed', async () => {
  assert.strictEqual((await call('POST', '/api/items/2/review', null, staff)).status, 200);
  assert.ok((await call('GET', '/api/state', null, staff)).data.rev.includes(2));
});
test('archive hides the item from staff and restore brings it back', async () => {
  await call('PATCH', '/api/items/5/status', { status: 'ARCHIVED' }, owner);
  assert.ok(!(await call('GET', '/api/state', null, staff)).data.items.some(i => i.id === 5));
  assert.strictEqual((await call('PUT', '/api/items/5', { c: 10 }, staff)).status, 404);
  await call('PATCH', '/api/items/5/status', { status: 'ACTIVE' }, owner);
  assert.ok((await call('GET', '/api/state', null, staff)).data.items.some(i => i.id === 5));
});
test('count history records who entered it', async () => {
  const { data } = await call('GET', '/api/items/3/logs', null, owner); assert.ok(data.logs.length >= 1); assert.strictEqual(data.logs[0].user, 'staff');
});
test('owner manages accounts and staff is blocked', async () => {
  assert.strictEqual((await call('GET', '/api/users', null, staff)).status, 403);
  assert.strictEqual((await call('POST', '/api/users', { username: 'barista1', password: 'secret1', role: 'staff' }, owner)).status, 201);
  assert.strictEqual((await call('POST', '/api/login', { role: 'staff', username: 'barista1', password: 'secret1' })).status, 200);
  assert.strictEqual((await call('DELETE', '/api/users', { username: 'owner' }, owner)).status, 400);
});
test('login is limited to 5 failed tries a minute (429)', async () => {
  let last; for (let i = 0; i < 7; i++) last = await call('POST', '/api/login', { role: 'staff', username: 'staff', password: 'bad' });
  assert.strictEqual(last.status, 429);
});
