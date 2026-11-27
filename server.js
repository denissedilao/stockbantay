// STOCKBANTAY MVP server: Node.js 18+, no npm packages.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

// ---------- data (stands in for the repository layer; one JSON file) ----------
function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 32).toString('hex'); }
function makeUser(username, role, pw) { const salt = crypto.randomBytes(16).toString('hex'); return { username, role, salt, hash: hashPw(pw, salt) }; }
function seed() {
  const now = new Date().toISOString();
  const mk = (id, n, u, c, m) => ({ id, n, u, c, m, status: 'ACTIVE', created_at: now });
  const items = [mk(1, 'LPG Gas', 'tank', 0, 1), mk(2, 'Fresh Milk', 'L', 3, 5), mk(3, 'Coffee Beans', 'kg', 8, 3), mk(4, 'Sugar', 'kg', 6, 2), mk(5, 'Paper Cups', 'pcs', 120, 50)];
  const reminders = [
    { id: 1, ingredient_id: 1, message: 'LPG Gas is out of stock.', is_resolved: false, created_at: now },
    { id: 2, ingredient_id: 2, message: 'Fresh Milk is low (3 L left, minimum 5 L).', is_resolved: false, created_at: now }];
  return { users: [makeUser('owner', 'owner', process.env.OWNER_PASSWORD || 'owner123'), makeUser('staff', 'staff', process.env.STAFF_PASSWORD || 'staff123')],
    items, logs: [], reminders, nextItem: 6, nextLog: 1, nextReminder: 3 };
}
let db;
function load() { try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { db = seed(); save(); } }
function save() { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); }
load();

// ---------- business rules ----------
const statusOf = i => (i.c <= 0 ? 'Out of stock' : i.c < i.m ? 'Low' : 'OK');
const num = v => (typeof v === 'number' && isFinite(v) && v >= 0 ? v : null);
function applyReminder(item) {
  const open = db.reminders.filter(r => r.ingredient_id === item.id && !r.is_resolved);
  if (item.c < item.m || item.c <= 0) {
    if (!open.length) db.reminders.push({ id: db.nextReminder++, ingredient_id: item.id, created_at: new Date().toISOString(), is_resolved: false,
      message: item.c <= 0 ? `${item.n} is out of stock.` : `${item.n} is low (${item.c} ${item.u} left, minimum ${item.m} ${item.u}).` });
  } else open.forEach(r => (r.is_resolved = true));
}
const view = i => ({ ...i, s: statusOf(i) });

// ---------- auth: tokens + login limit ----------
const tokens = new Map(), fails = new Map();
function limited(ip) { const now = Date.now(); const a = (fails.get(ip) || []).filter(t => now - t < 60000); fails.set(ip, a); return a.length >= 5; }
function authUser(req) { const h = req.headers.authorization || ''; const t = h.startsWith('Bearer ') ? h.slice(7) : ''; return tokens.get(t) || null; }

// ---------- http helpers ----------
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
function body(req) { return new Promise(r => { let s = ''; req.on('data', c => { s += c; if (s.length > 1e5) req.destroy(); }); req.on('end', () => { try { r(s ? JSON.parse(s) : {}); } catch { r(null); } }); }); }

async function api(req, res, url) {
  const p = url.pathname, m = req.method, ip = req.socket.remoteAddress;
  if (p === '/api/login' && m === 'POST') {
    if (limited(ip)) return send(res, 429, { error: 'Too many attempts. Try again in a minute.' });
    const b = await body(req); if (!b) return send(res, 400, { error: 'Invalid JSON.' });
    const u = db.users.find(x => x.username === String(b.username || '').trim().toLowerCase());
    const ok = u && u.role === b.role && crypto.timingSafeEqual(Buffer.from(hashPw(String(b.password || ''), u.salt)), Buffer.from(u.hash));
    if (!ok) { fails.get(ip).push(Date.now()); return send(res, 401, { error: 'Wrong username or password.' }); }
    const token = crypto.randomBytes(24).toString('hex'); tokens.set(token, { username: u.username, role: u.role });
    return send(res, 200, { token, role: u.role, username: u.username });
  }
  const user = authUser(req); if (!user) return send(res, 401, { error: 'Please log in.' });
  const owner = user.role === 'owner';
  const need = () => { if (!owner) { send(res, 403, { error: 'Owner only.' }); return false; } return true; };
  let mt;

  if (p === '/api/state' && m === 'GET') {
    const items = db.items.filter(i => owner || i.status === 'ACTIVE').map(view);
    const rev = db.items.filter(i => { const r = db.reminders.filter(x => x.ingredient_id === i.id); return r.length && r.every(x => x.is_resolved) && statusOf(i) !== 'OK'; }).map(i => i.id);
    return send(res, 200, { items, rev, user });
  }
  if (p === '/api/reminders' && m === 'GET') return send(res, 200, { reminders: db.reminders.filter(r => owner || (db.items.find(i => i.id === r.ingredient_id) || {}).status === 'ACTIVE') });
  if (p === '/api/items' && m === 'POST') {
    if (!need()) return; const b = await body(req); const n = String((b && b.n) || '').trim(), u = String((b && b.u) || '').trim();
    if (!b || !n || !u || n.length > 60 || u.length > 20 || num(b.c) === null || num(b.m) === null) return send(res, 400, { error: 'Name, unit, stock and minimum are required.' });
    const it = { id: db.nextItem++, n, u, c: b.c, m: b.m, status: 'ACTIVE', created_at: new Date().toISOString() };
    db.items.push(it); db.logs.push({ id: db.nextLog++, ingredient_id: it.id, user: user.username, quantity: it.c, logged_at: it.created_at }); applyReminder(it); save();
    return send(res, 201, { item: view(it) });
  }
  if ((mt = p.match(/^\/api\/items\/(\d+)(\/review|\/status|\/logs)?$/))) {
    const id = +mt[1], sub = mt[2], it = db.items.find(i => i.id === id);
    if (sub === '/logs' && m === 'GET') return it ? send(res, 200, { logs: db.logs.filter(l => l.ingredient_id === id).slice(-10).reverse() }) : send(res, 404, { error: 'Not found.' });
    if (sub === '/review' && m === 'POST') { if (!it) return send(res, 404, { error: 'Not found.' }); db.reminders.filter(r => r.ingredient_id === id).forEach(r => (r.is_resolved = true)); save(); return send(res, 200, { ok: true }); }
    if (sub === '/status' && m === 'PATCH') {
      if (!need()) return; const b = await body(req); if (!it) return send(res, 404, { error: 'Not found.' });
      if (!b || !['ACTIVE', 'ARCHIVED'].includes(b.status)) return send(res, 400, { error: 'Status must be ACTIVE or ARCHIVED.' });
      it.status = b.status; save(); return send(res, 200, { item: view(it) });
    }
    if (!sub && m === 'PUT') {
      const b = await body(req); if (!it || it.status !== 'ACTIVE') return send(res, 404, { error: 'Ingredient not found.' });
      if (!b || num(b.c) === null || (b.m !== undefined && num(b.m) === null)) return send(res, 400, { error: 'Enter a valid number.' });
      if (b.m !== undefined && b.m !== it.m) { if (!owner) return send(res, 403, { error: 'Only the owner can change the minimum.' }); it.m = b.m; }
      it.c = b.c; db.logs.push({ id: db.nextLog++, ingredient_id: id, user: user.username, quantity: b.c, logged_at: new Date().toISOString() }); applyReminder(it); save();
      return send(res, 200, { item: view(it) });
    }
    if (!sub && m === 'DELETE') {
      if (!need()) return; if (!it) return send(res, 404, { error: 'Not found.' });
      db.items = db.items.filter(i => i.id !== id); db.logs = db.logs.filter(l => l.ingredient_id !== id); db.reminders = db.reminders.filter(r => r.ingredient_id !== id); save(); return send(res, 200, { ok: true });
    }
  }
  if (p === '/api/users') {
    if (!need()) return;
    if (m === 'GET') return send(res, 200, { users: db.users.map(u => ({ username: u.username, role: u.role })) });
    const b = await body(req); if (!b) return send(res, 400, { error: 'Invalid JSON.' });
    if (m === 'POST') {
      const un = String(b.username || '').trim().toLowerCase();
      if (!/^[a-z0-9_]{3,20}$/.test(un) || String(b.password || '').length < 6 || !['owner', 'staff'].includes(b.role)) return send(res, 400, { error: 'Username 3-20 letters/numbers, password 6+ characters.' });
      if (db.users.some(u => u.username === un)) return send(res, 400, { error: 'Username is taken.' });
      db.users.push(makeUser(un, b.role, b.password)); save(); return send(res, 201, { ok: true });
    }
    if (m === 'DELETE') {
      if (b.username === user.username) return send(res, 400, { error: 'You cannot delete your own account.' });
      const n = db.users.length; db.users = db.users.filter(u => u.username !== b.username);
      if (db.users.length === n) return send(res, 404, { error: 'User not found.' }); save(); return send(res, 200, { ok: true });
    }
  }
  if (p === '/api/password' && m === 'PUT') {
    const b = await body(req); const u = db.users.find(x => x.username === user.username);
    if (!b || hashPw(String(b.current || ''), u.salt) !== u.hash) return send(res, 400, { error: 'Current password is wrong.' });
    if (String(b.password || '').length < 6) return send(res, 400, { error: 'New password needs 6 or more characters.' });
    u.salt = crypto.randomBytes(16).toString('hex'); u.hash = hashPw(b.password, u.salt); save(); return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'Not found.' });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) { console.error(e); send(res, 500, { error: 'Server error.' }); }
}).listen(PORT, () => console.log('STOCKBANTAY running on port ' + PORT));
