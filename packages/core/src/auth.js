// Passwords, sessions and what people see about each other.
import crypto from 'node:crypto';
import * as store from './store.js';
import { IS_PROD, ANON_SESSION_MS, MEMBER_SESSION_MS } from './config.js';
import { enforceAccess, selfExtras } from './anon.js';

export function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(`${salt.toString('hex')}:${key.toString('hex')}`)));
  });
}

export function verifyPassword(password, stored) {
  return new Promise((resolve, reject) => {
    const [saltHex, keyHex] = String(stored).split(':');
    if (!saltHex || !keyHex) return resolve(false);
    crypto.scrypt(password, Buffer.from(saltHex, 'hex'), 64, (err, key) => {
      if (err) return reject(err);
      const expected = Buffer.from(keyHex, 'hex');
      resolve(expected.length === key.length && crypto.timingSafeEqual(expected, key));
    });
  });
}
// Used to keep sign-in timing similar when the username doesn't exist.
export const DUMMY_HASH = await hashPassword(crypto.randomBytes(16).toString('hex'));

export const publicUser = (u) => ({
  id: u.id,
  username: u.is_anon ? null : u.username,
  displayName: u.display_name,
  isAnon: !!u.is_anon,
  avatar: u.avatar ?? null,
});
// How you see yourself: adds anonymous-mode status and, on your anonymous identity, your real account.
export const selfUser = async (u) => ({ ...publicUser(u), ...(await selfExtras(u)) });

// A browser-session cookie: closing the browser signs you out, so the login page comes first
// next time. (Saved passwords can sign you back in from there; see public/js/auth.js.)
export const setSessionCookie = (res, token) => res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', secure: IS_PROD, path: '/' });

export async function startSession(res, user) {
  const token = crypto.randomBytes(32).toString('base64url');
  await store.createSession(token, user.id, user.is_anon ? ANON_SESSION_MS : MEMBER_SESSION_MS);
  setSessionCookie(res, token);
  return token;
}

// The session's user, or null. An anonymous identity whose paid access ran out is switched back
// to its account; `req.anonExpired` says that just happened.
export async function currentUser(req) {
  const token = req.cookies?.sid;
  if (!token) return null;
  const user = await store.getSessionUser(token);
  if (!user) return null;
  const acting = await enforceAccess(token, user);
  if (acting.id !== user.id) req.anonExpired = true;
  return acting;
}

// Best-effort rate limiting. Each server instance counts on its own, which is fine for abuse
// protection; it isn't an exact global limit.
export function rateLimit(max, windowMs, keyOf = (req) => req.ip) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    if (hits.size > 5000) for (const [k, e] of hits) if (now > e.reset) hits.delete(k);
    const key = keyOf(req);
    let e = hits.get(key);
    if (!e || now > e.reset) hits.set(key, (e = { count: 0, reset: now + windowMs }));
    if (++e.count > max) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes.' });
    next();
  };
}

// Per-tab flood protection for chat actions: at most 8 in 5 seconds.
const sent = new Map();
export function allowAction(conn) {
  const now = Date.now();
  const list = (sent.get(conn) ?? []).filter((t) => now - t < 5000);
  if (sent.size > 5000) sent.clear();
  if (list.length >= 8) { sent.set(conn, list); return false; }
  list.push(now);
  sent.set(conn, list);
  return true;
}

export { MEMBER_SESSION_MS };
