// The whole TextUG server as one Express app. On Vercel it runs inside a single function
// (apps/web/api/index.js); locally apps/web/dev.js runs it with `npm run dev`.
import express from 'express';
import cookieParser from 'cookie-parser';
import crypto from 'node:crypto';
import path from 'node:path';
import * as store from './store.js';
import { isUniqueError } from './db.js';
import {
  USERNAME_RE, MEMBER_SESSION_MS, MEDIA_NAME_RE, MEDIA_MIME, IMAGE_EXTS, MAX_UPLOAD_BYTES, ICE_SERVERS, IS_PROD, DAY, extOf,
} from './config.js';
import {
  hashPassword, verifyPassword, DUMMY_HASH, publicUser, selfUser, startSession, setSessionCookie, currentUser, rateLimit, allowAction,
} from './auth.js';
import {
  accessStatus, accountIdOf, personaFor, startTrial, personaIdOf, paystack, paystackKey, addPayment, getPayment, fulfil, PRICE_PESEWAS,
} from './anon.js';
import { realtime, GLOBAL } from './realtime.js';
import { createHub } from './hub.js';
import { handlers, peopleList } from './rpc.js';
import { saveFile, removeFile, localPath, storageKind } from './storage.js';
import './handlers/chat.js';
import './handlers/social.js';
import { groupCallsFor, tabClosed } from './handlers/calls.js';

// Identify a file by its first bytes (never trust the browser's content type).
function sniffMedia(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  const head = buf.subarray(0, 6).toString('ascii');
  if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'webm';
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') return 'ogg';
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return 'm4a';
  return null;
}

const tagOf = (token) => store.hashToken(token).slice(0, 16); // tells a browser session's tabs apart

// Send something to every tab of one browser session (to reload them or send them to the login page).
async function toSession(userIds, token, reason) {
  const hub = createHub();
  for (const uid of userIds) hub.io.to(`user:${uid}`).emit('__session', { tag: tagOf(token), reason });
  await hub.flush();
}

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

export function createApp({ viewsDir } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', process.env.VERCEL ? true : 'loopback');
  app.use(cookieParser());

  const view = (name) => path.join(viewsDir, name);
  const authLimiter = rateLimit(20, 10 * 60 * 1000);
  const anonLimiter = rateLimit(30, 10 * 60 * 1000);
  const uploadLimiter = rateLimit(80, 10 * 60 * 1000);

  // ---------- Paystack webhook (needs the raw body to check the signature) ----------
  app.post('/api/paystack/webhook', express.raw({ type: () => true, limit: '200kb' }), wrap(async (req, res) => {
    const key = paystackKey();
    const signature = req.get('x-paystack-signature') || '';
    if (!key || !Buffer.isBuffer(req.body)) return res.sendStatus(401);
    const expected = crypto.createHmac('sha512', key).update(req.body).digest('hex');
    const valid = signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
    if (!valid) return res.sendStatus(401);
    let event;
    try { event = JSON.parse(req.body.toString('utf8')); } catch { return res.sendStatus(400); }
    if (event.event === 'charge.success' && event.data?.reference) {
      const paid = await fulfil(event.data.reference, event.data);
      if (typeof paid === 'number') await notifyAnonStatus(paid);
    }
    res.sendStatus(200);
  }));

  // ---------- uploads (raw body) ----------
  app.post('/api/upload', uploadLimiter, express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES }), wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    const ext = sniffMedia(req.body);
    if (!ext) return res.status(400).json({ error: 'Only PNG, JPEG, GIF or WebP images (or voice notes) are supported.' });
    const name = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
    const url = await saveFile(name, req.body, MEDIA_MIME[ext]);
    await store.addUpload(name, user.id, url);
    res.json({ name, kind: IMAGE_EXTS.has(ext) ? 'image' : 'audio' });
  }));

  app.use(express.json({ limit: '64kb' }));

  // ---------- pages ----------
  // The login page always comes first, even if this browser is still signed in.
  app.get('/', (req, res) => res.redirect('/login'));
  app.get('/login', (req, res) => res.sendFile(view('login.html')));
  app.get('/chat', wrap(async (req, res) => ((await currentUser(req)) ? res.sendFile(view('chat.html')) : res.redirect('/login'))));

  // ---------- accounts ----------

  async function validateAccount(body, fallbackName) {
    const { username, password, displayName } = body ?? {};
    if (typeof username !== 'string' || !USERNAME_RE.test(username)) return { status: 400, error: 'Username must be 3–20 letters, numbers or underscores.' };
    if (/^anon_/i.test(username)) return { status: 400, error: 'Usernames starting with "anon_" are reserved.' };
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) return { status: 400, error: 'Password must be 8–128 characters.' };
    const name = (typeof displayName === 'string' ? displayName.trim() : '') || fallbackName || username;
    if (name.length > 30) return { status: 400, error: 'Display name must be 30 characters or fewer.' };
    if (await store.findUserByUsername(username)) return { status: 409, error: 'That username is taken.' };
    return { username, password, displayName: name };
  }

  app.post('/api/signup', authLimiter, wrap(async (req, res) => {
    const v = await validateAccount(req.body);
    if (v.error) return res.status(v.status).json({ error: v.error });
    let user;
    try {
      user = await store.createUser({ ...v, passwordHash: await hashPassword(v.password) });
    } catch (err) {
      if (isUniqueError(err)) return res.status(409).json({ error: 'That username is taken.' });
      throw err;
    }
    await startSession(res, user);
    res.json({ user: publicUser(user) });
  }));

  app.post('/api/signin', authLimiter, wrap(async (req, res) => {
    const { username, password } = req.body ?? {};
    if (typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'Enter your username and password.' });
    const user = await store.findUserByUsername(username.trim());
    const ok = await verifyPassword(password, user && !user.is_anon ? user.password_hash : DUMMY_HASH);
    if (!user || user.is_anon || !ok) return res.status(401).json({ error: 'Incorrect username or password.' });
    await startSession(res, user);
    res.json({ user: publicUser(user) });
  }));

  // An old-style anonymous guest claims a real account, keeping their identity and messages.
  app.post('/api/go-public', authLimiter, wrap(async (req, res) => {
    const token = req.cookies.sid;
    const current = await currentUser(req);
    if (!current) return res.status(401).json({ error: 'Not signed in.' });
    if (!current.is_anon) return res.status(400).json({ error: 'This account is already public.' });
    if (current.owner_id) return res.status(400).json({ error: 'You’re in anonymous mode. Switch back to your account instead.' });
    const v = await validateAccount(req.body, current.display_name);
    if (v.error) return res.status(v.status).json({ error: v.error });
    let user;
    try {
      user = await store.makeMember(current.id, { ...v, passwordHash: await hashPassword(v.password) });
    } catch (err) {
      if (isUniqueError(err)) return res.status(409).json({ error: 'That username is taken.' });
      throw err;
    }
    if (!user) return res.status(400).json({ error: 'This account is already public.' });
    await store.extendSession(token, MEMBER_SESSION_MS);
    setSessionCookie(res, token);
    const hub = createHub();
    hub.io.to(`user:${user.id}`).emit('me', await selfUser(user));
    hub.io.emit('userUpdated', publicUser(user));
    await hub.flush();
    res.json({ user: publicUser(user) });
  }));

  app.post('/api/anonymous', (req, res) => {
    res.status(410).json({ error: 'Sign up or log in, then turn on Anonymous mode from your profile menu. The first week is free.' });
  });

  app.post('/api/logout', wrap(async (req, res) => {
    const token = req.cookies.sid;
    if (token) {
      const user = await store.getSessionUser(token);
      await store.deleteSession(token);
      if (user) await toSession([user.id], token, 'logout').catch(() => {});
    }
    res.clearCookie('sid', { path: '/' });
    res.json({ ok: true });
  }));

  app.get('/api/me', wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    res.json({ user: await selfUser(user) });
  }));

  // ---------- anonymous mode (7-day trial, then paid through Paystack) ----------

  // tell every tab of the account (real and anonymous) about a change
  async function notifyAnonStatus(accountId) {
    const persona = await personaIdOf(accountId);
    const hub = createHub();
    const target = hub.io.to(`user:${accountId}`);
    (persona ? target.to(`user:${persona}`) : target).emit('anon:status', await accessStatus(accountId));
    await hub.flush();
  }

  app.get('/api/anon/status', wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    res.json(await accessStatus(accountIdOf(user)));
  }));

  app.post('/api/anon/enable', anonLimiter, wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    if (user.owner_id) return res.json({ ok: true, user: await selfUser(user) });
    if (user.is_anon) return res.status(400).json({ error: 'Create an account first, then turn on anonymous mode.' });
    const status = await accessStatus(user.id);
    if (!status.active) {
      return res.status(402).json({ error: 'Your free week is over. Pay GH₵ 10 to use anonymous mode for 30 days.', needsPayment: true, status });
    }
    const persona = await personaFor(user);
    await startTrial(user.id);
    await store.setSessionUser(req.cookies.sid, persona.id);
    await toSession([user.id], req.cookies.sid, 'switch').catch(() => {});
    res.json({ ok: true, user: await selfUser(persona) });
  }));

  app.post('/api/anon/disable', anonLimiter, wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    if (!user.owner_id) return res.json({ ok: true, user: await selfUser(user) });
    await store.setSessionUser(req.cookies.sid, user.owner_id);
    await toSession([user.id], req.cookies.sid, 'switch').catch(() => {});
    res.json({ ok: true, user: await selfUser(await store.getUser(user.owner_id)) });
  }));

  // Start a Paystack checkout. Body: { email }. Returns { url } to send the browser to.
  app.post('/api/anon/pay', anonLimiter, wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    if (user.is_anon && !user.owner_id) return res.status(400).json({ error: 'Create an account first.' });
    if (!paystackKey()) return res.status(503).json({ error: 'Payments aren’t set up on this server yet. The owner needs to add a Paystack key.' });
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 200) return res.status(400).json({ error: 'Enter a valid email address for your receipt.' });
    const accountId = accountIdOf(user);
    const reference = `tug_${accountId}_${crypto.randomBytes(8).toString('hex')}`;
    const base = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
    await addPayment(reference, accountId, email);
    try {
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
  }));

  // Paystack sends the buyer back here after paying.
  app.get('/api/anon/paystack/callback', wrap(async (req, res) => {
    const reference = String(req.query.reference || req.query.trxref || '');
    let paid = false;
    try {
      if (await getPayment(reference)) {
        paid = await fulfil(reference, await paystack('GET', `/transaction/verify/${encodeURIComponent(reference)}`));
        if (typeof paid === 'number') await notifyAnonStatus(paid);
      }
    } catch (err) {
      console.error('Paystack verify failed:', err.message);
    }
    res.redirect(`/chat?anon=${paid ? 'paid' : 'failed'}`);
  }));

  // ---------- calls: ICE servers ----------
  app.get('/api/ice', wrap(async (req, res) => {
    if (!(await currentUser(req))) return res.status(401).json({ error: 'Not signed in.' });
    res.json({ iceServers: ICE_SERVERS });
  }));

  // ---------- files ----------
  // Only signed-in people who can see the message or story a file belongs to get its address.
  app.get('/uploads/:name', wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) return res.sendStatus(401);
    const { name } = req.params;
    const upload = MEDIA_NAME_RE.test(name) && await store.getUpload(name);
    if (!upload) return res.sendStatus(404);
    const [msg, story, avatar, attachment] = await Promise.all([
      store.messageByMedia(name), store.storyByImage(name), store.isAvatar(name), store.isAttachment(name),
    ]);
    // profile pictures and photos on posts, listings and events are visible to everyone signed in
    let allowed = upload.user_id === user.id || avatar || attachment;
    if (msg) allowed ||= msg.room_id != null || msg.recipient_id === user.id || msg.sender_id === user.id
      || (msg.group_id != null && await store.isGroupMember(msg.group_id, user.id));
    if (story) allowed ||= story.expires_at > Date.now();
    if (!allowed) return res.sendStatus(404);
    res.set({ 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
    if (upload.url) return res.redirect(302, upload.url);
    res.set({ 'Content-Type': MEDIA_MIME[extOf(name)], 'Content-Security-Policy': "default-src 'none'", 'Cache-Control': 'private, max-age=31536000, immutable' });
    res.sendFile(localPath(name));
  }));

  // ---------- live connection ----------

  // A tab opens: register it and send everything the page needs to start.
  app.post('/api/connect', wrap(async (req, res) => {
    const me = await currentUser(req);
    if (!me) return res.status(401).json({ error: 'unauthorized' });
    const conn = await store.addConnection(me.id, req.cookies.sid);
    const online = await realtime.online();
    if (!online.has(me.id)) online.set(me.id, new Set());
    online.get(me.id).add(conn);
    const hub = createHub({ conn });
    const [selfMe, rooms, people, stories, friends, groups, blocks, groupCalls] = await Promise.all([
      selfUser(me), store.listRooms(), peopleList(online), store.activeStories(), store.friendsFor(me.id),
      store.groupsFor(me.id), store.blockedIds(me.id), groupCallsFor(hub.io, me.id, online),
    ]);
    // let everyone else add this person (anonymous identities aren't on their lists yet)
    hub.socket.broadcast.emit('person', { ...publicUser(me), online: true, lastSeen: null });
    // Telling others is nice to have: if it fails, still let this tab in.
    await hub.flush().catch((err) => console.error('connect: could not announce the new tab:', err.message));
    res.json({
      conn, tag: tagOf(req.cookies.sid), userId: me.id, realtime: realtime.clientConfig(),
      init: { me: selfMe, rooms, people, stories, friends, groups, blocks, groupCalls },
    });
  }));

  // Ably asks for a permission slip for this tab.
  app.get('/api/realtime/token', wrap(async (req, res) => {
    const me = await currentUser(req);
    if (!me) return res.status(401).json({ error: 'unauthorized' });
    res.json(await realtime.token(me));
  }));

  // Without Ably (local development), the server streams updates itself.
  if (realtime.name === 'local') {
    app.get('/api/realtime/stream', wrap(async (req, res) => {
      const me = await currentUser(req);
      const tab = await store.getConnection(String(req.query.conn || ''));
      if (!me || !tab || tab.user_id !== me.id) return res.sendStatus(401);
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.flushHeaders();
      const send = (name, data) => res.write(`data: ${JSON.stringify({ name, data })}\n\n`);
      const online = await realtime.online();
      send('__presence_sync', { members: [...online].map(([userId, conns]) => ({ userId, conns: [...conns] })) });
      const detach = realtime.attach({ conn: tab.conn, userId: me.id, send });
      // A visible heartbeat, so the tab can tell a quiet stream from a dead one.
      const ping = setInterval(() => send('__ping', Date.now()), 15000);
      req.on('close', () => { clearInterval(ping); detach(); });
    }));
  }

  // A tab asks for something (what used to be socket.emit). Body: { e: event, a: [args], conn }
  app.post('/api/rpc', wrap(async (req, res) => {
    const me = await currentUser(req);
    if (!me) return res.status(401).json({ error: 'unauthorized' });
    if (req.anonExpired) return res.json({ expired: true });
    const { e, a, conn } = req.body ?? {};
    const handler = typeof e === 'string' && handlers.get(e);
    if (!handler) return res.status(404).json({ error: 'Unknown action.' });
    const tab = await store.getConnection(conn);
    if (!tab || tab.user_id !== me.id) return res.status(409).json({ reconnect: true });
    const hub = createHub({ conn });
    let onlineP = null;
    const ctx = {
      me, conn, io: hub.io, socket: hub.socket,
      allow: () => allowAction(conn),
      online: () => (onlineP ??= realtime.online()),
    };
    const result = await handler(ctx, ...(Array.isArray(a) ? a : []));
    await hub.flush();
    res.json({ r: result ?? null });
  }));

  // A tab is closing (sent with navigator.sendBeacon, so the body may arrive as text).
  app.post('/api/bye', express.text({ type: () => true, limit: '2kb' }), wrap(async (req, res) => {
    const me = await currentUser(req);
    let conn = null;
    try { conn = JSON.parse(typeof req.body === 'string' ? req.body : '{}').conn; } catch {}
    const tab = me && await store.getConnection(conn);
    if (tab && tab.user_id === me.id) {
      const hub = createHub({ conn });
      const online = await realtime.online();
      online.get(me.id)?.delete(conn);
      await tabClosed(hub.io, conn, me.id, online);
      await hub.flush();
    }
    res.sendStatus(204);
  }));

  // ---------- daily cleanup (Vercel Cron) ----------
  app.get('/api/cron/cleanup', wrap(async (req, res) => {
    const secret = process.env.CRON_SECRET;
    if (secret && req.get('authorization') !== `Bearer ${secret}`) return res.sendStatus(401);
    if (!secret && IS_PROD) return res.status(503).json({ error: 'Set CRON_SECRET to run the cleanup.' });
    await store.purgeExpired();
    const orphans = await store.orphanUploads(DAY);
    for (const f of orphans) {
      await removeFile(f.name, f.url);
      await store.deleteUploadRow(f.name);
    }
    res.json({ ok: true, removedFiles: orphans.length });
  }));

  // Says which services are in use and whether each one actually answers.
  app.get('/api/health', wrap(async (req, res) => {
    const { sql } = await import('./db.js');
    const probe = async (fn) => {
      try { await fn(); return 'ok'; } catch (err) { return `error: ${err.code ? `${err.code} ` : ''}${err.message}`.slice(0, 200); }
    };
    const [database, realtimeStatus] = await Promise.all([
      probe(() => sql.one('SELECT 1 AS ok')),
      probe(() => realtime.check()),
    ]);
    const ok = database === 'ok' && realtimeStatus === 'ok';
    res.status(ok ? 200 : 503).json({
      ok,
      database: await sql.kind(), databaseStatus: database,
      realtime: realtime.name, realtimeStatus,
      storage: storageKind,
    });
  }));

  app.use((err, req, res, _next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'That file is too big. The limit is 4 MB.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });

  return app;
}

export { GLOBAL };
