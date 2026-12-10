// Anonymous mode: a paid feature for real accounts.
//
// Each account can switch to an anonymous identity (a separate "persona" user with a random
// name, linked to the account by users.owner_id). Other people only ever see the persona. The
// account owner gets a free 7-day trial starting the first time they turn it on; after that it
// costs GH₵ 10 for 30 days, paid with Mobile Money or card through Paystack.
//
// Switching identity just points the browser's session at the persona (or back at the account).
// (The routes are in app.js.)
import crypto from 'node:crypto';
import { sql } from './db.js';
import * as store from './store.js';
import { DAY } from './config.js';

export const TRIAL_MS = 7 * DAY;
export const PERIOD_MS = 30 * DAY;
export const PRICE_PESEWAS = 1000; // GH₵ 10.00
const PAYSTACK_BASE = process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co';
export const paystackKey = () => process.env.PAYSTACK_SECRET_KEY || '';

// The real account behind a user (the user itself, or the owner of a persona).
export const accountIdOf = (user) => user.owner_id ?? user.id;
const accessRow = (accountId) => sql.one('SELECT * FROM anon_access WHERE account_id = ?', [accountId]);
export const personaIdOf = async (accountId) => (await accessRow(accountId))?.persona_id ?? null;

// { trialStartedAt, trialEndsAt, paidUntil, active, onTrial, price, periodDays, paymentsEnabled }
export async function accessStatus(accountId) {
  const a = (await accessRow(accountId)) || {};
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
export async function enforceAccess(token, user) {
  if (!user?.owner_id || (await accessStatus(user.owner_id)).active) return user;
  await store.setSessionUser(token, user.owner_id);
  return store.getUser(user.owner_id);
}

export const startTrial = (accountId) =>
  sql.run('UPDATE anon_access SET trial_started_at = ? WHERE account_id = ? AND trial_started_at IS NULL', [Date.now(), accountId]);

const ADJECTIVES = ['Quiet', 'Swift', 'Clever', 'Brave', 'Sunny', 'Misty', 'Lucky', 'Calm', 'Bold', 'Witty', 'Gentle', 'Bright'];
const ANIMALS = ['Fox', 'Owl', 'Panda', 'Otter', 'Tiger', 'Falcon', 'Koala', 'Lynx', 'Heron', 'Gecko', 'Eagle', 'Dolphin'];
const pick = (arr) => arr[crypto.randomInt(arr.length)];

// The account's anonymous identity, created the first time.
export async function personaFor(account) {
  await sql.run('INSERT INTO anon_access (account_id) VALUES (?) ON CONFLICT DO NOTHING', [account.id]);
  const a = await accessRow(account.id);
  const existing = a.persona_id && (await store.getUser(a.persona_id));
  if (existing) return existing;
  const persona = await store.createUser({
    username: `anon_${crypto.randomBytes(6).toString('hex')}`,
    displayName: `${pick(ADJECTIVES)} ${pick(ANIMALS)} #${crypto.randomInt(1000, 10000)}`,
    isAnon: true,
    ownerId: account.id,
  });
  await sql.run('UPDATE anon_access SET persona_id = ? WHERE account_id = ?', [persona.id, account.id]);
  return persona;
}

// What the signed-in person sees about themselves (never sent to anyone else).
export async function selfExtras(user) {
  const account = user.owner_id ? await store.getUser(user.owner_id) : user;
  return {
    isPersona: !!user.owner_id,
    account: user.owner_id ? { id: account.id, displayName: account.display_name, username: account.username } : null,
    anon: user.is_anon && !user.owner_id ? null : await accessStatus(accountIdOf(user)),
  };
}

// ---------- Paystack ----------

export async function paystack(method, pathname, body) {
  const res = await fetch(`${PAYSTACK_BASE}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${paystackKey()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.status === false) throw new Error(data.message || `Paystack error (${res.status})`);
  return data.data;
}

export const addPayment = (reference, accountId, email) => sql.run(
  `INSERT INTO payments (reference, account_id, amount, currency, email, status, created_at) VALUES (?, ?, ?, 'GHS', ?, 'pending', ?)`,
  [reference, accountId, PRICE_PESEWAS, email, Date.now()]
);
export const getPayment = (reference) => sql.one('SELECT * FROM payments WHERE reference = ?', [reference]);

// Record a successful charge once. `charge` is Paystack's transaction object. Returns the paying
// account's id when this call recorded it (so the caller can tell their tabs), true if it was
// already recorded, false if not paid.
export async function fulfil(reference, charge) {
  const payment = await getPayment(reference);
  if (!payment || payment.status !== 'pending') return payment?.status === 'paid';
  const ok = charge?.status === 'success' && charge.currency === 'GHS' && Number(charge.amount) >= payment.amount
    && charge.reference === reference;
  if (!ok) {
    if (charge?.status === 'failed' || charge?.status === 'abandoned') {
      await sql.run("UPDATE payments SET status = 'failed' WHERE reference = ? AND status = 'pending'", [reference]);
    }
    return false;
  }
  const marked = await sql.run("UPDATE payments SET status = 'paid', paid_at = ? WHERE reference = ? AND status = 'pending'", [Date.now(), reference]);
  if (!marked.rowCount) return true; // another request already did it
  // 30 more days, starting after any time already paid for or left on the trial
  const status = await accessStatus(payment.account_id);
  const from = Math.max(Date.now(), status.paidUntil ?? 0, status.onTrial && status.trialEndsAt ? status.trialEndsAt : 0);
  await sql.run('INSERT INTO anon_access (account_id) VALUES (?) ON CONFLICT DO NOTHING', [payment.account_id]);
  await sql.run('UPDATE anon_access SET paid_until = ? WHERE account_id = ?', [from + PERIOD_MS, payment.account_id]);
  return payment.account_id;
}
