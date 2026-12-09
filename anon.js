// Anonymous mode: a paid feature for real accounts.
//
// Each account can switch to an anonymous identity (a separate "persona" user with a random
// name, linked to the account by users.owner_id). Other people only ever see the persona, so
// anonymous messages are never tied to the real name in the app. The account owner gets a free
// 7-day trial starting the first time they turn it on; after that it costs GH₵ 10 for 30 days,
// paid with Mobile Money or card through Paystack.
//
// Switching identity just points the browser's session at the persona (or back at the account).
import crypto from 'node:crypto';
import express from 'express';
import * as db from './db.js';

const sql = db.raw;
const DAY = 24 * 60 * 60 * 1000;
export const TRIAL_MS = 7 * DAY;
export const PERIOD_MS = 30 * DAY;
export const PRICE_PESEWAS = 1000; // GH₵ 10.00
const PAYSTACK_BASE = process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co';
const paystackKey = () => process.env.PAYSTACK_SECRET_KEY || '';

const userCols = new Set(sql.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
if (!userCols.has('owner_id')) sql.exec('ALTER TABLE users ADD COLUMN owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE');
sql.exec(`
  CREATE TABLE IF NOT EXISTS anon_access (
    account_id       INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    persona_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
    trial_started_at INTEGER,
    paid_until       INTEGER
  );
  CREATE TABLE IF NOT EXISTS payments (
    reference  TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount     INTEGER NOT NULL,           -- pesewas
    currency   TEXT NOT NULL,
    email      TEXT NOT NULL,
    status     TEXT NOT NULL,              -- 'pending' | 'paid' | 'failed'
    created_at INTEGER NOT NULL,
    paid_at    INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_users_owner ON users(owner_id);
`);

const q = {
  access: sql.prepare('SELECT * FROM anon_access WHERE account_id = ?'),
  ensureAccess: sql.prepare('INSERT OR IGNORE INTO anon_access (account_id) VALUES (?)'),
  startTrial: sql.prepare('UPDATE anon_access SET trial_started_at = ? WHERE account_id = ? AND trial_started_at IS NULL'),
  setPersona: sql.prepare('UPDATE anon_access SET persona_id = ? WHERE account_id = ?'),
  setPaidUntil: sql.prepare('UPDATE anon_access SET paid_until = ? WHERE account_id = ?'),
  setSessionUser: sql.prepare('UPDATE sessions SET user_id = ? WHERE token_hash = ?'),
  addPayment: sql.prepare(`INSERT INTO payments (reference, account_id, amount, currency, email, status, created_at)
    VALUES (?, ?, ?, 'GHS', ?, 'pending', ?)`),
  payment: sql.prepare('SELECT * FROM payments WHERE reference = ?'),
  markPayment: sql.prepare("UPDATE payments SET status = ?, paid_at = ? WHERE reference = ? AND status = 'pending'"),
  personas: sql.prepare('SELECT id, owner_id FROM users WHERE owner_id IS NOT NULL'),
};

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

// The real account behind a user (the user itself, or the owner of a persona).
export const accountIdOf = (user) => user.owner_id ?? user.id;

// { trialStartedAt, trialEndsAt, paidUntil, active, onTrial, price, periodDays, paymentsEnabled }
export function accessStatus(accountId) {
  const a = q.access.get(accountId) || {};
  const now = Date.now();
  const trialEndsAt = a.trial_started_at ? a.trial_started_at + TRIAL_MS : null;
  const paidUntil = a.paid_until ?? null;
  const onTrial = !a.trial_started_at || trialEndsAt > now; // never used = trial still available
  return {
    trialStartedAt: a.trial_started_at ?? null,
    trialEndsAt,
    paidUntil: paidUntil && paidUntil > now ? paidUntil : null,
    active: onTrial || (paidUntil ?? 0) > now,
    onTrial: onTrial && !((paidUntil ?? 0) > now),
    price: PRICE_PESEWAS,
    periodDays: PERIOD_MS / DAY,
    trialDays: TRIAL_MS / DAY,
    paymentsEnabled: !!paystackKey(),
  };
}

// If a session is on a persona whose access ran out, move it back to the real account.
// Returns the user the session should act as.
export function enforceAccess(token, user) {
  if (!user?.owner_id || accessStatus(user.owner_id).active) return user;
  q.setSessionUser.run(user.owner_id, hashToken(token));
  return db.getUser(user.owner_id);
}

const ADJECTIVES = ['Quiet', 'Swift', 'Clever', 'Brave', 'Sunny', 'Misty', 'Lucky', 'Calm', 'Bold', 'Witty', 'Gentle', 'Bright'];
const ANIMALS = ['Fox', 'Owl', 'Panda', 'Otter', 'Tiger', 'Falcon', 'Koala', 'Lynx', 'Heron', 'Gecko', 'Eagle', 'Dolphin'];
const pick = (arr) => arr[crypto.randomInt(arr.length)];

function personaFor(account) {
  q.ensureAccess.run(account.id);
  const a = q.access.get(account.id);
  const existing = a.persona_id && db.getUser(a.persona_id);
  if (existing) return existing;
  const persona = db.createUser({
    username: `anon_${crypto.randomBytes(6).toString('hex')}`,
    displayName: `${pick(ADJECTIVES)} ${pick(ANIMALS)} #${crypto.randomInt(1000, 10000)}`,
    isAnon: true,
  });
  sql.prepare('UPDATE users SET owner_id = ? WHERE id = ?').run(account.id, persona.id);
  q.setPersona.run(persona.id, account.id);
  return db.getUser(persona.id);
}

// What the signed-in person sees about themselves (never sent to anyone else).
export function selfExtras(user) {
  const accountId = accountIdOf(user);
  const account = user.owner_id ? db.getUser(user.owner_id) : user;
  return {
    isPersona: !!user.owner_id,
    account: user.owner_id ? { id: account.id, displayName: account.display_name, username: account.username } : null,
    anon: user.is_anon && !user.owner_id ? null : accessStatus(accountId),
  };
}

// ---------- Paystack ----------

async function paystack(method, pathname, body) {
  const res = await fetch(`${PAYSTACK_BASE}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${paystackKey()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.status === false) throw new Error(data.message || `Paystack error (${res.status})`);
  return data.data;
}

// Record a successful charge once. `charge` is Paystack's transaction object.
function fulfil(reference, charge, onPaid) {
  const payment = q.payment.get(reference);
  if (!payment || payment.status !== 'pending') return payment?.status === 'paid';
  const ok = charge?.status === 'success' && charge.currency === 'GHS' && Number(charge.amount) >= payment.amount
    && charge.reference === reference;
  if (!ok) {
    if (charge?.status === 'failed' || charge?.status === 'abandoned') q.markPayment.run('failed', null, reference);
    return false;
  }
  if (!q.markPayment.run('paid', Date.now(), reference).changes) return true; // another request already did it
  // 30 more days, starting after any time already paid for or left on the trial
  const status = accessStatus(payment.account_id);
  const from = Math.max(Date.now(), status.paidUntil ?? 0, status.onTrial && status.trialEndsAt ? status.trialEndsAt : 0);
  q.ensureAccess.run(payment.account_id);
  q.setPaidUntil.run(from + PERIOD_MS, payment.account_id);
  onPaid(payment.account_id);
  return true;
}

// ---------- routes ----------

let webhookNotify = () => {};

// Paystack's server-to-server notification (set /api/paystack/webhook as the webhook URL in the
// Paystack dashboard). Needs the raw body to check the signature, so register it before express.json().
export function registerPaystackWebhook(app) {
  app.post('/api/paystack/webhook', express.raw({ type: () => true, limit: '200kb' }), (req, res) => {
    const key = paystackKey();
    const signature = req.get('x-paystack-signature') || '';
    if (!key || !Buffer.isBuffer(req.body)) return res.sendStatus(401);
    const expected = crypto.createHmac('sha512', key).update(req.body).digest('hex');
    const valid = signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
    if (!valid) return res.sendStatus(401);
    let event;
    try { event = JSON.parse(req.body.toString('utf8')); } catch { return res.sendStatus(400); }
    if (event.event === 'charge.success' && event.data?.reference) fulfil(event.data.reference, event.data, webhookNotify);
    res.sendStatus(200);
  });
}

// ctx: { io, currentUser, selfUser, rateLimit }
export function registerAnonRoutes(app, ctx) {
  const { io, currentUser, selfUser } = ctx;
  const limiter = ctx.rateLimit(30, 10 * 60 * 1000);

  // tell every tab of the account (real and anonymous) about a change
  const notify = (accountId) => {
    const persona = q.access.get(accountId)?.persona_id;
    const room = io.to(`user:${accountId}`);
    (persona ? room.to(`user:${persona}`) : room).emit('anon:status', accessStatus(accountId));
  };
  // move every open tab of this browser session to the new identity
  const reconnect = (token) => io.in(`session:${token}`).disconnectSockets(true);

  app.get('/api/anon/status', (req, res) => {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    res.json(accessStatus(accountIdOf(user)));
  });

  // Turn anonymous mode on: start (or continue) the trial, or require payment.
  app.post('/api/anon/enable', limiter, (req, res) => {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    if (user.owner_id) return res.json({ ok: true, user: selfUser(user) });
    if (user.is_anon) return res.status(400).json({ error: 'Create an account first, then turn on anonymous mode.' });
    const status = accessStatus(user.id);
    if (!status.active) {
      return res.status(402).json({ error: 'Your free week is over. Pay GH₵ 10 to use anonymous mode for 30 days.', needsPayment: true, status });
    }
    const persona = personaFor(user);
    q.startTrial.run(Date.now(), user.id);
    q.setSessionUser.run(persona.id, hashToken(req.cookies.sid));
    reconnect(req.cookies.sid);
    res.json({ ok: true, user: selfUser(persona) });
  });

  // Back to the real account.
  app.post('/api/anon/disable', limiter, (req, res) => {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    if (!user.owner_id) return res.json({ ok: true, user: selfUser(user) });
    q.setSessionUser.run(user.owner_id, hashToken(req.cookies.sid));
    reconnect(req.cookies.sid);
    res.json({ ok: true, user: selfUser(db.getUser(user.owner_id)) });
  });

  // Start a Paystack checkout. Body: { email }. Returns { url } to send the browser to.
  app.post('/api/anon/pay', limiter, async (req, res) => {
    try {
      const user = currentUser(req);
      if (!user) return res.status(401).json({ error: 'Not signed in.' });
      if (user.is_anon && !user.owner_id) return res.status(400).json({ error: 'Create an account first.' });
      if (!paystackKey()) return res.status(503).json({ error: 'Payments aren’t set up on this server yet. The owner needs to add a Paystack key.' });
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 200) {
        return res.status(400).json({ error: 'Enter a valid email address for your receipt.' });
      }
      const accountId = accountIdOf(user);
      const reference = `tug_${accountId}_${crypto.randomBytes(8).toString('hex')}`;
      const base = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
      q.addPayment.run(reference, accountId, PRICE_PESEWAS, email, Date.now());
      const data = await paystack('POST', '/transaction/initialize', {
        email, amount: PRICE_PESEWAS, currency: 'GHS', reference,
        channels: ['mobile_money', 'card'],
        callback_url: `${base}/api/anon/paystack/callback`,
        metadata: { purpose: 'TextUG anonymous mode, 30 days' },
      });
      res.json({ url: data.authorization_url, reference });
    } catch (err) {
      console.error('Paystack initialize failed:', err.message);
      res.status(502).json({ error: 'Couldn’t start the payment. Please try again in a moment.' });
    }
  });

  // Paystack sends the buyer back here after paying.
  app.get('/api/anon/paystack/callback', async (req, res) => {
    const reference = String(req.query.reference || req.query.trxref || '');
    let paid = false;
    try {
      if (q.payment.get(reference)) paid = fulfil(reference, await paystack('GET', `/transaction/verify/${encodeURIComponent(reference)}`), notify);
    } catch (err) {
      console.error('Paystack verify failed:', err.message);
    }
    res.redirect(`/chat?anon=${paid ? 'paid' : 'failed'}`);
  });

  webhookNotify = notify;

  // Every minute: anyone still anonymous after their access ran out goes back to their account.
  setInterval(async () => {
    for (const { id, owner_id: ownerId } of q.personas.all()) {
      if (accessStatus(ownerId).active) continue;
      for (const s of await io.in(`user:${id}`).fetchSockets()) {
        q.setSessionUser.run(ownerId, hashToken(s.data.token));
        s.emit('anon:expired');
        setTimeout(() => s.disconnect(true), 300);
      }
    }
  }, 60 * 1000).unref();
}
