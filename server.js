import express from 'express';
import webpush from 'web-push';
import { WebSocketServer } from 'ws';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const MAX_TEAM = 6;
// Google sign-in is offered only when both values are set.
const GOOGLE_ID = process.env.GOOGLE_CLIENT_ID || '', GOOGLE_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const GOOGLE_ON = !!(GOOGLE_ID && GOOGLE_SECRET);
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
fs.mkdirSync(MEDIA_DIR, { recursive: true });

// ---------- database ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'showup.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL DEFAULT '',
  treat TEXT NOT NULL DEFAULT '', streak_goal INTEGER NOT NULL DEFAULT 4, treat_base INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, name TEXT NOT NULL,
  avatar TEXT, tz TEXT NOT NULL DEFAULT 'UTC', goal_days INTEGER NOT NULL DEFAULT 4,
  wager TEXT NOT NULL DEFAULT '', reminder_days TEXT NOT NULL DEFAULT '[]', reminder_time TEXT,
  last_reminded TEXT, onboarded INTEGER NOT NULL DEFAULT 0,
  team_id INTEGER NOT NULL REFERENCES teams(id), joined_day TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS workouts (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, team_id INTEGER NOT NULL, day TEXT NOT NULL,
  photo TEXT, caption TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'logged',
  decided_by INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS workouts_team ON workouts(team_id, created_at);
CREATE INDEX IF NOT EXISTS workouts_user ON workouts(user_id, day);
CREATE TABLE IF NOT EXISTS reactions (workout_id INTEGER NOT NULL, user_id INTEGER NOT NULL, emoji TEXT NOT NULL,
  PRIMARY KEY (workout_id, user_id, emoji));
CREATE TABLE IF NOT EXISTS comments (id INTEGER PRIMARY KEY, workout_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
  text TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS nudges (id INTEGER PRIMARY KEY, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL,
  message TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS week_results (
  id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL, user_id INTEGER NOT NULL, week_start TEXT NOT NULL,
  goal INTEGER NOT NULL, done INTEGER NOT NULL, hit INTEGER NOT NULL, wager TEXT NOT NULL DEFAULT '',
  settled INTEGER NOT NULL DEFAULT 0, UNIQUE (user_id, week_start)
);
CREATE TABLE IF NOT EXISTS promise_votes (workout_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (workout_id, user_id));
CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, user_id INTEGER NOT NULL, sub TEXT NOT NULL);
`);
// Accounts created through Google have an empty `pass` until the person sets a password.
if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'google_id')) db.exec('ALTER TABLE users ADD COLUMN google_id TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_google ON users(google_id)');
const stmts = new Map();
const q = (sql) => { let s = stmts.get(sql); if (!s) stmts.set(sql, (s = db.prepare(sql))); return s; };
const get = (sql, ...a) => q(sql).get(...a);
const all = (sql, ...a) => q(sql).all(...a);
const run = (sql, ...a) => q(sql).run(...a);

// ---------- web push ----------
const vapidFile = path.join(DATA_DIR, 'vapid.json');
let vapid;
if (fs.existsSync(vapidFile)) vapid = JSON.parse(fs.readFileSync(vapidFile, 'utf8'));
else { vapid = webpush.generateVAPIDKeys(); fs.writeFileSync(vapidFile, JSON.stringify(vapid), { mode: 0o600 }); }
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', vapid.publicKey, vapid.privateKey);

function notify(userIds, payload) {
  for (const uid of new Set(userIds)) {
    for (const row of all('SELECT endpoint, sub FROM push_subs WHERE user_id = ?', uid)) {
      webpush.sendNotification(JSON.parse(row.sub), JSON.stringify(payload)).catch((e) => {
        if (e.statusCode === 404 || e.statusCode === 410) run('DELETE FROM push_subs WHERE endpoint = ?', row.endpoint);
      });
    }
  }
}

// ---------- helpers ----------
const now = () => Date.now();
const validTz = (tz) => { if (typeof tz !== 'string' || !tz) return false; try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };
const localDay = (tz, d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const localHM = (tz, d = new Date()) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
const addDays = (day, n) => { const d = new Date(day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (day) => (new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7; // Monday = 0
const weekStart = (day) => addDays(day, -weekday(day));
const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const COUNTED = `status IN ('logged','approved')`;
const countDays = (uid, from, to) =>
  get(`SELECT COUNT(DISTINCT day) n FROM workouts WHERE user_id = ? AND day BETWEEN ? AND ? AND ${COUNTED}`, uid, from, to).n;

function hashPass(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function checkPass(pw, stored) {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  const a = Buffer.from(hash, 'hex'), b = crypto.scryptSync(pw, salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function newCode() {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  for (;;) {
    const s = Array.from(crypto.randomBytes(6), (b) => abc[b % abc.length]).join('');
    const code = s.slice(0, 3) + '-' + s.slice(3);
    if (!get('SELECT 1 FROM teams WHERE code = ?', code)) return code;
  }
}
const newTeam = () => Number(run('INSERT INTO teams (code, created_at) VALUES (?, ?)', newCode(), now()).lastInsertRowid);
const members = (teamId) => all('SELECT * FROM users WHERE team_id = ? ORDER BY joined_day, id', teamId);
const removeMedia = (name) => { if (name) fs.rm(path.join(MEDIA_DIR, name), { force: true }, () => {}); };
function saveJpeg(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  const name = crypto.randomBytes(16).toString('hex') + '.jpg';
  fs.writeFileSync(path.join(MEDIA_DIR, name), buf);
  return name;
}

// Close out every finished week for each member (lazy: runs whenever a team is viewed).
function settleTeam(teamId) {
  for (const u of members(teamId)) {
    const cur = weekStart(localDay(u.tz));
    let w = weekStart(u.joined_day);
    if (weekday(u.joined_day) !== 0) w = addDays(w, 7); // a partial first week is a warm-up
    for (; w < cur; w = addDays(w, 7)) {
      if (get('SELECT 1 FROM week_results WHERE user_id = ? AND week_start = ?', u.id, w)) continue;
      const done = countDays(u.id, w, addDays(w, 6));
      run('INSERT OR IGNORE INTO week_results (team_id, user_id, week_start, goal, done, hit, wager) VALUES (?,?,?,?,?,?,?)',
        teamId, u.id, w, u.goal_days, done, done >= u.goal_days ? 1 : 0, u.wager);
    }
  }
}
function recomputeWeek(uid, day) {
  const w = weekStart(day);
  const r = get('SELECT id, goal FROM week_results WHERE user_id = ? AND week_start = ?', uid, w);
  if (!r) return;
  const done = countDays(uid, w, addDays(w, 6));
  run('UPDATE week_results SET done = ?, hit = ? WHERE id = ?', done, done >= r.goal ? 1 : 0, r.id);
}
function teamStreak(teamId) {
  const rows = all('SELECT week_start, MIN(hit) ok FROM week_results WHERE team_id = ? GROUP BY week_start ORDER BY week_start DESC', teamId);
  let n = 0, expect = null;
  for (const r of rows) {
    if (!r.ok || (expect && r.week_start !== expect)) break;
    n++; expect = addDays(r.week_start, -7);
  }
  return n;
}
function hydrate(rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id).join(',');
  const reacts = all(`SELECT workout_id, user_id, emoji FROM reactions WHERE workout_id IN (${ids})`);
  const comms = all(`SELECT c.id, c.workout_id, c.user_id, c.text, c.created_at, u.name FROM comments c
    LEFT JOIN users u ON u.id = c.user_id WHERE c.workout_id IN (${ids}) ORDER BY c.id`);
  const votes = all(`SELECT workout_id, user_id FROM promise_votes WHERE workout_id IN (${ids})`);
  return rows.map((r) => {
    const reactions = {};
    for (const x of reacts) if (x.workout_id === r.id) (reactions[x.emoji] ||= []).push(x.user_id);
    return { ...r, name: r.name || 'Former member', reactions,
      ...(r.status === 'pending' ? { approvals: votes.filter((v) => v.workout_id === r.id).map((v) => v.user_id) } : {}),
      comments: comms.filter((c) => c.workout_id === r.id).map(({ workout_id, ...c }) => ({ ...c, name: c.name || 'Former member' })) };
  });
}
const WORKOUT_COLS = `w.id, w.user_id, w.day, w.photo, w.caption, w.status, w.created_at, u.name, u.avatar`;

function buildState(me) {
  settleTeam(me.team_id);
  const team = get('SELECT * FROM teams WHERE id = ?', me.team_id);
  const streak = teamStreak(team.id);
  if (team.treat_base > streak) { run('UPDATE teams SET treat_base = 0 WHERE id = ?', team.id); team.treat_base = 0; }
  const mem = members(team.id).map((u) => {
    const today = localDay(u.tz), ws = weekStart(today);
    const days = all(`SELECT DISTINCT day FROM workouts WHERE user_id = ? AND day BETWEEN ? AND ? AND ${COUNTED}`, u.id, ws, addDays(ws, 6)).map((r) => r.day);
    return { id: u.id, name: u.name, avatar: u.avatar, goal_days: u.goal_days, wager: u.wager, today, week_start: ws, days };
  });
  const feed = hydrate(all(`SELECT ${WORKOUT_COLS} FROM workouts w LEFT JOIN users u ON u.id = w.user_id
    WHERE w.team_id = ? ORDER BY w.created_at DESC LIMIT 40`, team.id));
  const tab = all(`SELECT r.id, r.user_id, u.name, r.week_start, r.goal, r.done, r.wager, r.settled FROM week_results r
    JOIN users u ON u.id = r.user_id WHERE r.team_id = ? AND r.hit = 0 AND r.wager != '' ORDER BY r.week_start DESC LIMIT 40`, team.id);
  const nudges = all(`SELECT n.id, n.message, n.created_at, u.name FROM nudges n LEFT JOIN users u ON u.id = n.from_id
    WHERE n.to_id = ? AND n.seen = 0 ORDER BY n.id DESC LIMIT 10`, me.id);
  const today = localDay(me.tz);
  return {
    me: { id: me.id, name: me.name, email: me.email, avatar: me.avatar, tz: me.tz, goal_days: me.goal_days, wager: me.wager,
      reminder_days: JSON.parse(me.reminder_days), reminder_time: me.reminder_time, onboarded: !!me.onboarded,
      has_password: !!me.pass, google: !!me.google_id },
    today, week_start: weekStart(today),
    team: { id: team.id, name: team.name, code: team.code, treat: team.treat, streak_goal: team.streak_goal,
      streak, treat_progress: Math.max(0, streak - team.treat_base), members: mem, max: MAX_TEAM },
    feed, tab, nudges,
  };
}

// ---------- app ----------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  const host = /^[a-z0-9.:\-\[\]]+$/i.test(req.headers.host || '') ? req.headers.host : '';
  const wsSrc = host ? ` ${req.secure ? 'wss' : 'ws'}://${host}` : ''; // older Safari does not match wss: under 'self'
  res.setHeader('Content-Security-Policy',
    `default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'${wsSrc}; frame-ancestors 'none'`);
  next();
});
app.use(express.json({ limit: '50kb' }));
app.use(express.raw({ type: 'image/jpeg', limit: '5mb' }));

// Same-origin guard for state-changing requests (on top of SameSite cookies).
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && req.headers.origin) {
    let host = ''; try { host = new URL(req.headers.origin).host; } catch {}
    if (host !== req.headers.host) return res.status(403).json({ error: 'Cross-origin request blocked' });
  }
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// ---------- live updates ----------
// Each open app holds a WebSocket. It carries no data: after any change the server tells the affected
// team's sockets to refresh, and they fetch /api/state as usual.
const sockets = new Map(); // user id -> Set of sockets
function live(userIds, exceptClient) {
  for (const uid of new Set(userIds)) {
    for (const ws of sockets.get(uid) || []) if (ws.readyState === 1 && !(exceptClient && ws.client === exceptClient)) ws.send('{"type":"refresh"}');
  }
}
// After a successful change, refresh everyone in the team the caller was in and the team they are in now.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET') return next();
  res.on('finish', () => {
    if (res.statusCode >= 400 || !req.me?.id) return;
    try {
      const ids = new Set([req.me.id]);
      const nowTeam = get('SELECT team_id FROM users WHERE id = ?', req.me.id)?.team_id;
      for (const t of new Set([req.me.team_id, nowTeam])) if (t) for (const m of all('SELECT id FROM users WHERE team_id = ?', t)) ids.add(m.id);
      live(ids, String(req.headers['x-client'] || '').slice(0, 40));
    } catch (e) { console.error('live update failed:', e); }
  });
  next();
});

const attempts = new Map();
function limited(req, res, next) {
  const t = now(), key = req.ip;
  const a = (attempts.get(key) || []).filter((x) => t - x < 15 * 60e3);
  if (a.length >= 20) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  a.push(t); attempts.set(key, a); next();
}
setInterval(() => { const t = now(); for (const [k, a] of attempts) if (!a.some((x) => t - x < 15 * 60e3)) attempts.delete(k); }, 60e3).unref();

const cookieToken = (req) => /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
function startSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  run('INSERT INTO sessions (token, user_id, created_at) VALUES (?,?,?)', token, userId, now());
  res.setHeader('Set-Cookie', `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${req.secure ? '; Secure' : ''}`);
}
function auth(req, res, next) {
  const token = cookieToken(req);
  const me = token && get('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?', token);
  if (!me) return res.status(401).json({ error: 'Please sign in' });
  req.me = me; next();
}
const fail = (res, msg, code = 400) => res.status(code).json({ error: msg });
const sendState = (req, res) => res.json(buildState(get('SELECT * FROM users WHERE id = ?', req.me.id)));

// --- accounts ---
app.post('/api/signup', limited, (req, res) => {
  const email = text(req.body?.email, 200).toLowerCase(), name = text(req.body?.name, 40), pw = String(req.body?.password ?? '');
  const tz = validTz(req.body?.tz) ? req.body.tz : 'UTC';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 'Enter a valid email address');
  if (!name) return fail(res, 'Tell us your first name');
  if (pw.length < 8 || pw.length > 200) return fail(res, 'Password needs at least 8 characters');
  if (get('SELECT 1 FROM users WHERE email = ?', email)) return fail(res, 'That email already has an account — sign in instead', 409);
  const id = Number(run('INSERT INTO users (email, pass, name, tz, team_id, joined_day, created_at) VALUES (?,?,?,?,?,?,?)',
    email, hashPass(pw), name, tz, newTeam(), localDay(tz), now()).lastInsertRowid);
  startSession(req, res, id);
  req.me = { id }; sendState(req, res);
});
app.post('/api/login', limited, (req, res) => {
  const u = get('SELECT * FROM users WHERE email = ?', text(req.body?.email, 200).toLowerCase());
  if (!u || !checkPass(String(req.body?.password ?? ''), u.pass)) return fail(res, 'Wrong email or password', 401);
  startSession(req, res, u.id);
  req.me = u; sendState(req, res);
});
app.post('/api/logout', (req, res) => {
  const token = cookieToken(req);
  if (token) run('DELETE FROM sessions WHERE token = ?', token);
  res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

// --- Google sign-in (OAuth 2.0 authorization code flow) ---
const CLEAR_GSTATE = 'gstate=; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=0';
const googleRedirect = (req) => (PUBLIC_URL || `${req.protocol}://${req.get('host')}`) + '/auth/google/callback';
app.get('/api/config', (req, res) => res.json({ google: GOOGLE_ON }));
app.get('/auth/google', (req, res) => {
  if (!GOOGLE_ON) return res.redirect('/?auth_error=off');
  const state = crypto.randomBytes(24).toString('hex');
  res.setHeader('Set-Cookie', `gstate=${state}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=600${req.secure ? '; Secure' : ''}`);
  res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: GOOGLE_ID, redirect_uri: googleRedirect(req), response_type: 'code', scope: 'openid email profile', state, prompt: 'select_account',
  }));
});
app.get('/auth/google/callback', async (req, res) => {
  const done = (query, cookies = []) => { res.setHeader('Set-Cookie', [CLEAR_GSTATE, ...cookies]); res.redirect('/' + query); };
  try {
    if (!GOOGLE_ON) return done('?auth_error=off');
    const want = /(?:^|;\s*)gstate=([a-f0-9]{48})/.exec(req.headers.cookie || '')?.[1];
    const got = String(req.query.state || ''), code = String(req.query.code || '');
    if (req.query.error) return done('?auth_error=cancelled');
    if (!want || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)) || !code) return done('?auth_error=state');
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ code, client_id: GOOGLE_ID, client_secret: GOOGLE_SECRET, redirect_uri: googleRedirect(req), grant_type: 'authorization_code' }),
    });
    if (!r.ok) { console.error('Google token exchange failed:', r.status, (await r.text()).slice(0, 300)); return done('?auth_error=google'); }
    // The ID token comes straight from Google over TLS, so its claims can be read without checking the signature.
    const c = JSON.parse(Buffer.from(String((await r.json()).id_token).split('.')[1], 'base64url').toString('utf8'));
    if (c.aud !== GOOGLE_ID || !['https://accounts.google.com', 'accounts.google.com'].includes(c.iss) || !c.sub || !(c.exp * 1000 > now())) return done('?auth_error=google');
    const sub = String(c.sub), email = text(c.email, 200).toLowerCase();
    let u = get('SELECT * FROM users WHERE google_id = ?', sub), linked = false;
    if (!u) {
      if (!email || c.email_verified !== true) return done('?auth_error=unverified');
      u = get('SELECT * FROM users WHERE email = ?', email);
      if (u) {
        // Nobody proved they owned this email when the password was set, so drop it (and any open sessions) on linking.
        linked = !!u.pass;
        run(`UPDATE users SET google_id = ?, pass = '' WHERE id = ?`, sub, u.id);
        run('DELETE FROM sessions WHERE user_id = ?', u.id);
      } else {
        const name = text(c.given_name || c.name || email.split('@')[0], 40) || 'Friend';
        const id = Number(run(`INSERT INTO users (email, pass, name, tz, team_id, joined_day, created_at, google_id) VALUES (?, '', ?, 'UTC', ?, ?, ?, ?)`,
          email, name, newTeam(), localDay('UTC'), now(), sub).lastInsertRowid);
        u = { id };
      }
    }
    const token = crypto.randomBytes(32).toString('hex');
    run('INSERT INTO sessions (token, user_id, created_at) VALUES (?,?,?)', token, u.id, now());
    done(linked ? '?linked=1' : '', [`sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${req.secure ? '; Secure' : ''}`]);
  } catch (e) { console.error('Google sign-in failed:', e); done('?auth_error=google'); }
});

app.get('/api/state', auth, sendState);

app.patch('/api/me', auth, (req, res) => {
  const b = req.body || {}, me = req.me;
  if (b.name !== undefined) { const n = text(b.name, 40); if (!n) return fail(res, 'Name cannot be empty'); run('UPDATE users SET name = ? WHERE id = ?', n, me.id); }
  if (b.goal_days !== undefined) {
    const g = Number(b.goal_days); if (!Number.isInteger(g) || g < 1 || g > 7) return fail(res, 'Goal must be 1–7 days');
    run('UPDATE users SET goal_days = ? WHERE id = ?', g, me.id);
  }
  if (b.wager !== undefined) run('UPDATE users SET wager = ? WHERE id = ?', text(b.wager, 80), me.id);
  if (b.tz !== undefined && validTz(b.tz)) run('UPDATE users SET tz = ? WHERE id = ?', b.tz, me.id);
  if (b.onboarded) run('UPDATE users SET onboarded = 1 WHERE id = ?', me.id);
  if (b.reminder_days !== undefined) {
    const d = Array.isArray(b.reminder_days) ? [...new Set(b.reminder_days.map(Number))].filter((n) => Number.isInteger(n) && n >= 0 && n <= 6) : [];
    run('UPDATE users SET reminder_days = ? WHERE id = ?', JSON.stringify(d), me.id);
  }
  if (b.reminder_time !== undefined) {
    const t = /^([01]\d|2[0-3]):[0-5]\d$/.test(b.reminder_time) ? b.reminder_time : null;
    // if today's time has already passed, start reminding tomorrow rather than firing immediately
    run('UPDATE users SET reminder_time = ?, last_reminded = ? WHERE id = ?', t, t && localHM(me.tz) >= t ? localDay(me.tz) : null, me.id);
  }
  if (b.password !== undefined) {
    if (me.pass && !checkPass(String(b.current_password ?? ''), me.pass)) return fail(res, 'Current password is wrong', 403);
    if (String(b.password).length < 8 || String(b.password).length > 200) return fail(res, 'Password needs at least 8 characters');
    run('UPDATE users SET pass = ? WHERE id = ?', hashPass(String(b.password)), me.id);
    run('DELETE FROM sessions WHERE user_id = ? AND token != ?', me.id, cookieToken(req));
  }
  sendState(req, res);
});
app.post('/api/me/avatar', auth, (req, res) => {
  const name = saveJpeg(req.body);
  if (!name) return fail(res, 'That photo could not be read');
  removeMedia(req.me.avatar);
  run('UPDATE users SET avatar = ? WHERE id = ?', name, req.me.id);
  sendState(req, res);
});
app.delete('/api/me', auth, (req, res) => {
  const me = req.me;
  if (me.pass ? !checkPass(String(req.body?.password ?? ''), me.pass) : req.body?.confirm !== 'DELETE') return fail(res, me.pass ? 'Password is wrong' : 'Type DELETE to confirm', 403);
  for (const w of all('SELECT id, photo FROM workouts WHERE user_id = ?', me.id)) {
    removeMedia(w.photo);
    run('DELETE FROM reactions WHERE workout_id = ?', w.id); run('DELETE FROM comments WHERE workout_id = ?', w.id);
    run('DELETE FROM promise_votes WHERE workout_id = ?', w.id);
  }
  removeMedia(me.avatar);
  for (const t of ['workouts', 'reactions', 'comments', 'promise_votes', 'week_results', 'push_subs', 'sessions']) run(`DELETE FROM ${t} WHERE user_id = ?`, me.id);
  run('DELETE FROM nudges WHERE from_id = ? OR to_id = ?', me.id, me.id);
  run('DELETE FROM users WHERE id = ?', me.id);
  if (!dropTeamIfEmpty(me.team_id)) resolveTeamPromises(me.team_id);
  res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

// --- team ---
function dropTeamIfEmpty(teamId) {
  if (get('SELECT 1 FROM users WHERE team_id = ?', teamId)) return false;
  if (!get('SELECT 1 FROM workouts WHERE team_id = ?', teamId)) run('DELETE FROM week_results WHERE team_id = ?', teamId);
  run('DELETE FROM teams WHERE id = ?', teamId);
  return true;
}
app.post('/api/team/join', auth, limited, (req, res) => {
  const me = req.me, code = text(req.body?.code, 12).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const team = get('SELECT * FROM teams WHERE code = ?', code.slice(0, 3) + '-' + code.slice(3));
  if (!team) return fail(res, 'No team found with that code', 404);
  if (team.id === me.team_id) return fail(res, 'You are already in this team');
  const mem = members(team.id);
  if (mem.length >= MAX_TEAM) return fail(res, `That team is full (${MAX_TEAM} people max)`);
  const solo = members(me.team_id).length === 1;
  run('UPDATE users SET team_id = ?, joined_day = ? WHERE id = ?', team.id, localDay(me.tz), me.id);
  if (solo) { // bring a solo history along rather than orphaning it
    run('UPDATE workouts SET team_id = ? WHERE team_id = ?', team.id, me.team_id);
    run('DELETE FROM week_results WHERE team_id = ?', me.team_id);
    run('DELETE FROM teams WHERE id = ?', me.team_id);
  }
  notify(mem.map((m) => m.id), { title: 'New teammate', body: `${me.name} joined your team`, url: '/' });
  sendState(req, res);
});
app.post('/api/team/leave', auth, (req, res) => {
  const me = req.me;
  if (members(me.team_id).length === 1) return fail(res, 'You are the only one here');
  run('UPDATE users SET team_id = ?, joined_day = ? WHERE id = ?', newTeam(), localDay(me.tz), me.id);
  run('DELETE FROM promise_votes WHERE user_id = ?', me.id);
  resolveTeamPromises(me.team_id);
  sendState(req, res);
});
app.patch('/api/team', auth, (req, res) => {
  const b = req.body || {}, id = req.me.team_id;
  if (b.name !== undefined) run('UPDATE teams SET name = ? WHERE id = ?', text(b.name, 40), id);
  if (b.treat !== undefined) run('UPDATE teams SET treat = ?, treat_base = ? WHERE id = ?', text(b.treat, 80), teamStreak(id), id);
  if (b.streak_goal !== undefined) {
    const g = Number(b.streak_goal); if (!Number.isInteger(g) || g < 1 || g > 52) return fail(res, 'Streak goal must be 1–52 weeks');
    run('UPDATE teams SET streak_goal = ? WHERE id = ?', g, id);
  }
  sendState(req, res);
});
app.post('/api/team/claim-treat', auth, (req, res) => {
  const t = get('SELECT * FROM teams WHERE id = ?', req.me.team_id), streak = teamStreak(t.id);
  if (!t.treat || streak - t.treat_base < t.streak_goal) return fail(res, 'Not unlocked yet');
  run(`UPDATE teams SET treat = '', treat_base = ? WHERE id = ?`, streak, t.id);
  sendState(req, res);
});

// --- workouts ---
const myWorkout = (req) => get('SELECT * FROM workouts WHERE id = ? AND team_id = ?', Number(req.params.id), req.me.team_id);
app.post('/api/workouts', auth, (req, res) => {
  const me = req.me, photo = saveJpeg(req.body);
  if (!photo) return fail(res, 'A photo is required to log a workout');
  const day = localDay(me.tz);
  run('INSERT INTO workouts (user_id, team_id, day, photo, caption, created_at) VALUES (?,?,?,?,?,?)',
    me.id, me.team_id, day, photo, text(req.query.caption, 200), now());
  const n = countDays(me.id, weekStart(day), addDays(weekStart(day), 6));
  notify(members(me.team_id).filter((m) => m.id !== me.id).map((m) => m.id),
    { title: `${me.name} showed up`, body: `${n} of ${me.goal_days} days this week${n >= me.goal_days ? ' — goal hit!' : ''}`, url: '/' });
  sendState(req, res);
});
app.get('/api/workouts/:id', auth, (req, res) => {
  const rows = all(`SELECT ${WORKOUT_COLS} FROM workouts w LEFT JOIN users u ON u.id = w.user_id WHERE w.id = ? AND w.team_id = ?`,
    Number(req.params.id), req.me.team_id);
  if (!rows.length) return fail(res, 'Not found', 404);
  res.json(hydrate(rows)[0]);
});
app.delete('/api/workouts/:id', auth, (req, res) => {
  const w = myWorkout(req);
  if (!w || w.user_id !== req.me.id) return fail(res, 'Not found', 404);
  removeMedia(w.photo);
  run('DELETE FROM reactions WHERE workout_id = ?', w.id); run('DELETE FROM comments WHERE workout_id = ?', w.id);
  run('DELETE FROM promise_votes WHERE workout_id = ?', w.id);
  run('DELETE FROM workouts WHERE id = ?', w.id);
  recomputeWeek(w.user_id, w.day);
  sendState(req, res);
});
app.post('/api/workouts/:id/react', auth, (req, res) => {
  const w = myWorkout(req), emoji = String(req.body?.emoji ?? '');
  if (!w) return fail(res, 'Not found', 404);
  if (!['💪', '🔥', '👏', '😅', '❤️'].includes(emoji)) return fail(res, 'Unknown reaction');
  const del = run('DELETE FROM reactions WHERE workout_id = ? AND user_id = ? AND emoji = ?', w.id, req.me.id, emoji);
  if (!del.changes) {
    run('INSERT INTO reactions (workout_id, user_id, emoji) VALUES (?,?,?)', w.id, req.me.id, emoji);
    if (w.user_id !== req.me.id) notify([w.user_id], { title: `${req.me.name} reacted ${emoji}`, body: 'to your workout', url: '/' });
  }
  sendState(req, res);
});
app.post('/api/workouts/:id/comments', auth, (req, res) => {
  const w = myWorkout(req), body = text(req.body?.text, 300);
  if (!w) return fail(res, 'Not found', 404);
  if (!body) return fail(res, 'Write something first');
  run('INSERT INTO comments (workout_id, user_id, text, created_at) VALUES (?,?,?,?)', w.id, req.me.id, body, now());
  if (w.user_id !== req.me.id) notify([w.user_id], { title: `${req.me.name} commented`, body, url: '/' });
  sendState(req, res);
});

// --- promises: "I worked out but forgot the photo" — a teammate decides whether it counts ---
app.post('/api/promises', auth, (req, res) => {
  const me = req.me, day = req.body?.day, note = text(req.body?.note, 200), today = localDay(me.tz);
  const others = members(me.team_id).filter((m) => m.id !== me.id);
  if (!others.length) return fail(res, 'You need a teammate to vouch for you');
  if (!isDay(day) || day > today || day < addDays(weekStart(today), -7)) return fail(res, 'Pick a day from this week or last week');
  if (!note) return fail(res, 'Say what you did');
  if (get(`SELECT 1 FROM workouts WHERE user_id = ? AND day = ? AND status IN ('logged','approved','pending')`, me.id, day))
    return fail(res, 'That day already has a workout or a pending promise');
  run(`INSERT INTO workouts (user_id, team_id, day, caption, status, created_at) VALUES (?,?,?,?, 'pending', ?)`, me.id, me.team_id, day, note, now());
  notify(others.map((m) => m.id), { title: `${me.name} sent a promise`, body: `"${note}" — does it count?`, url: '/' });
  sendState(req, res);
});
app.post('/api/promises/:id/decide', auth, (req, res) => {
  const w = myWorkout(req);
  if (!w || w.status !== 'pending') return fail(res, 'Not found', 404);
  if (w.user_id === req.me.id) return fail(res, 'A teammate has to decide this one', 403);
  if (!req.body?.approve) { // one "no" is enough
    run(`UPDATE workouts SET status = 'denied', decided_by = ? WHERE id = ?`, req.me.id, w.id);
    run('DELETE FROM promise_votes WHERE workout_id = ?', w.id);
    notify([w.user_id], { title: 'Promise declined', body: `${req.me.name} says it doesn't count`, url: '/' });
  } else {
    run('INSERT OR IGNORE INTO promise_votes (workout_id, user_id) VALUES (?,?)', w.id, req.me.id);
    if (!resolvePromise(w, req.me.id)) {
      const left = promiseWaiting(w).length;
      notify([w.user_id], { title: `${req.me.name} says it counts`, body: `Waiting on ${left} more teammate${left > 1 ? 's' : ''}`, url: '/' });
    }
  }
  sendState(req, res);
});

// A promise counts only once every other current member of the team has agreed.
function promiseWaiting(w) {
  const voted = new Set(all('SELECT user_id FROM promise_votes WHERE workout_id = ?', w.id).map((v) => v.user_id));
  return members(w.team_id).filter((m) => m.id !== w.user_id && !voted.has(m.id));
}
function resolvePromise(w, by = null) {
  if (members(w.team_id).filter((m) => m.id !== w.user_id).length === 0 || promiseWaiting(w).length) return false;
  run(`UPDATE workouts SET status = 'approved', decided_by = ? WHERE id = ?`, by, w.id);
  run('DELETE FROM promise_votes WHERE workout_id = ?', w.id);
  recomputeWeek(w.user_id, w.day);
  notify([w.user_id], { title: 'Promise accepted', body: 'Everyone agreed — it counts', url: '/' });
  return true;
}
// When someone leaves, promises that were only waiting on them can now go through.
function resolveTeamPromises(teamId) {
  for (const w of all(`SELECT * FROM workouts WHERE team_id = ? AND status = 'pending'`, teamId)) {
    if (get('SELECT 1 FROM promise_votes WHERE workout_id = ?', w.id)) resolvePromise(w);
  }
}

// --- nudges ---
app.post('/api/nudges', auth, (req, res) => {
  const me = req.me, to = get('SELECT id FROM users WHERE id = ? AND team_id = ?', Number(req.body?.to), me.team_id);
  if (!to || to.id === me.id) return fail(res, 'Not found', 404);
  if (get('SELECT COUNT(*) n FROM nudges WHERE from_id = ? AND to_id = ? AND created_at > ?', me.id, to.id, now() - 3600e3).n >= 5)
    return fail(res, 'Easy — give them a minute', 429);
  const message = text(req.body?.message, 120) || 'Time to show up!';
  run('INSERT INTO nudges (from_id, to_id, message, created_at) VALUES (?,?,?,?)', me.id, to.id, message, now());
  notify([to.id], { title: `${me.name} nudged you`, body: message, url: '/' });
  res.json({ ok: true });
});
app.post('/api/nudges/seen', auth, (req, res) => { run('UPDATE nudges SET seen = 1 WHERE to_id = ?', req.me.id); sendState(req, res); });

// --- stakes ---
app.post('/api/results/:id/settle', auth, (req, res) => {
  const r = get('SELECT * FROM week_results WHERE id = ? AND team_id = ?', Number(req.params.id), req.me.team_id);
  if (!r) return fail(res, 'Not found', 404);
  if (r.user_id === req.me.id) return fail(res, 'A teammate marks this as paid', 403);
  run('UPDATE week_results SET settled = 1 WHERE id = ?', r.id);
  sendState(req, res);
});

// --- history ---
app.get('/api/history', auth, (req, res) => {
  const month = String(req.query.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) return fail(res, 'Bad month');
  res.json(all(`SELECT w.id, w.user_id, w.day, w.photo, w.caption, w.status FROM workouts w
    WHERE w.team_id = ? AND w.day LIKE ? AND ${COUNTED} ORDER BY w.created_at`, req.me.team_id, month + '-%'));
});
app.get('/api/weeks', auth, (req, res) => {
  settleTeam(req.me.team_id);
  res.json(all(`SELECT r.week_start, r.user_id, u.name, r.goal, r.done, r.hit FROM week_results r JOIN users u ON u.id = r.user_id
    WHERE r.team_id = ? ORDER BY r.week_start DESC, r.user_id LIMIT 200`, req.me.team_id));
});

// --- push ---
app.get('/api/push/key', (req, res) => res.json({ key: vapid.publicKey }));
app.post('/api/push/subscribe', auth, (req, res) => {
  const sub = req.body;
  if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) return fail(res, 'Bad subscription');
  run('INSERT OR REPLACE INTO push_subs (endpoint, user_id, sub) VALUES (?,?,?)', sub.endpoint, req.me.id, JSON.stringify(sub));
  res.json({ ok: true });
});
app.post('/api/push/unsubscribe', auth, (req, res) => {
  run('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?', String(req.body?.endpoint ?? ''), req.me.id);
  res.json({ ok: true });
});

// --- media: only visible to people in the team it belongs to ---
app.get('/media/:name', auth, (req, res) => {
  const name = req.params.name;
  if (!/^[a-f0-9]{32}\.jpg$/.test(name)) return res.sendStatus(404);
  const ok = get('SELECT 1 FROM workouts WHERE photo = ? AND team_id = ?', name, req.me.team_id) ||
    get('SELECT 1 FROM users WHERE avatar = ? AND team_id = ?', name, req.me.team_id);
  if (!ok) return res.sendStatus(404);
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.sendFile(path.join(MEDIA_DIR, name));
});

app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use(express.static(path.join(__dirname, 'public'), {
  // revalidate on every load (cheap ETag check) so a deploy reaches installed apps straight away
  setHeaders: (res, file) => res.setHeader('Cache-Control', /\/icons\//.test(file) ? 'public, max-age=86400' : 'no-cache'),
}));
app.use('/api', (req, res) => fail(res, 'Not found', 404));
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return fail(res, 'That file is too large', 413);
  if (err.type === 'entity.parse.failed') return fail(res, 'Bad request');
  console.error(err);
  fail(res, 'Server error', 500);
});

// --- scheduled reminders (checked every minute, sent once per day per user) ---
setInterval(() => {
  try {
    for (const u of all(`SELECT * FROM users WHERE reminder_time IS NOT NULL AND reminder_days != '[]'`)) {
      const day = localDay(u.tz);
      if (u.last_reminded === day || localHM(u.tz) < u.reminder_time || !JSON.parse(u.reminder_days).includes(weekday(day))) continue;
      run('UPDATE users SET last_reminded = ? WHERE id = ?', day, u.id);
      if (get(`SELECT 1 FROM workouts WHERE user_id = ? AND day = ? AND ${COUNTED}`, u.id, day)) continue;
      notify([u.id], { title: 'Time to show up', body: 'Your workout is on the calendar for today. Snap the proof when you are done.', url: '/' });
    }
  } catch (e) { console.error('reminder loop', e); }
}, 60e3).unref();

const server = app.listen(PORT, () => console.log(`Showup listening on http://localhost:${PORT} (data: ${DATA_DIR})`));

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
server.on('upgrade', (req, socket, head) => {
  const refuse = (line) => { socket.write(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
  let url; try { url = new URL(req.url, 'http://x'); } catch { return refuse('400 Bad Request'); }
  if (url.pathname !== '/ws') return refuse('404 Not Found');
  let originHost = ''; try { originHost = new URL(req.headers.origin).host; } catch {}
  if (originHost !== req.headers.host) return refuse('403 Forbidden');
  const token = cookieToken(req);
  const me = token && get('SELECT user_id FROM sessions WHERE token = ?', token);
  if (!me) return refuse('401 Unauthorized');
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.client = (url.searchParams.get('c') || '').slice(0, 40);
    ws.alive = true;
    let set = sockets.get(me.user_id); if (!set) sockets.set(me.user_id, (set = new Set()));
    if (set.size >= 10) return ws.close(1013);
    set.add(ws);
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    ws.on('close', () => { set.delete(ws); if (!set.size && sockets.get(me.user_id) === set) sockets.delete(me.user_id); });
  });
});
// Drop dead connections, and keep live ones open through proxies that close idle sockets.
setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); } }, 30e3).unref();
