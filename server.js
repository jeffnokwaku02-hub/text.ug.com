import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import cookieParser from 'cookie-parser';
import * as db from './db.js';
import { registerSocial } from './social.js';
import { registerAnonRoutes, registerPaystackWebhook, enforceAccess, selfExtras } from './anon.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const DAY = 24 * 60 * 60 * 1000;
const MEMBER_SESSION_MS = 30 * DAY;
const ANON_SESSION_MS = 1 * DAY;

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const ROOM_RE = /^[a-zA-Z0-9_-]{2,24}$/;
const MAX_MESSAGE = 2000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const REACTIONS = new Set(['👍', '❤️', '😂', '😮', '😢', '😡']);
const MAX_VOICE_MS = 2 * 60 * 1000;
const STORY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ACTIVE_STORIES = 20;
const STORY_BGS = new Set(['indigo', 'sunset', 'ocean', 'forest', 'berry', 'charcoal']);
const MEDIA_NAME_RE = /^[a-f0-9]{32}\.(png|jpg|gif|webp|webm|ogg|m4a)$/;
const MEDIA_MIME = {
  png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/mp4',
};
const IMAGE_EXTS = new Set(['png', 'jpg', 'gif', 'webp']);
const AUDIO_EXTS = new Set(['webm', 'ogg', 'm4a']);
const extOf = (name) => name.split('.').pop();

// Identify a file by its first bytes (never trust the client's content type).
function sniffMedia(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  const head = buf.subarray(0, 6).toString('ascii');
  if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  // voice notes (whatever the browser's recorder produces)
  if (buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'webm';
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') return 'ogg';
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return 'm4a';
  return null;
}

// Checks that `name` is an unused upload of the right kind owned by `userId`.
function ownedUpload(name, userId, exts) {
  if (typeof name !== 'string' || !MEDIA_NAME_RE.test(name) || !exts.has(extOf(name))) return false;
  const upload = db.getUpload(name);
  return !!upload && upload.user_id === userId && !db.isUploadUsed(name);
}

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.disable('x-powered-by');
app.set('trust proxy', 'loopback');
registerPaystackWebhook(app); // needs the raw body, so it comes before the JSON parser
app.use(express.json({ limit: '10kb' }));
app.use(cookieParser());

// ---------- helpers ----------

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, 64, (err, key) =>
      err ? reject(err) : resolve(`${salt.toString('hex')}:${key.toString('hex')}`)
    );
  });
}

function verifyPassword(password, stored) {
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
const DUMMY_HASH = await hashPassword(crypto.randomBytes(16).toString('hex'));

const publicUser = (u) => ({
  id: u.id,
  username: u.is_anon ? null : u.username,
  displayName: u.display_name,
  isAnon: !!u.is_anon,
  avatar: u.avatar ?? null,
});
// How you see yourself: adds anonymous-mode status and, on your anonymous identity, your real account.
const selfUser = (u) => ({ ...publicUser(u), ...selfExtras(u) });

function startSession(res, user) {
  const token = crypto.randomBytes(32).toString('base64url');
  const anon = !!user.is_anon;
  db.createSession(token, user.id, anon ? ANON_SESSION_MS : MEMBER_SESSION_MS);
  // A browser-session cookie: closing the browser signs you out, so the login page comes first
  // next time. (Saved passwords can sign you back in from there; see public/js/auth.js.)
  res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', secure: IS_PROD });
}

// The session's user; an anonymous identity whose paid access ran out is switched back to its account.
const currentUser = (req) => {
  const token = req.cookies.sid;
  return token ? enforceAccess(token, db.getSessionUser(token)) : null;
};

function rateLimit(max, windowMs) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, e] of hits) if (now > e.reset) hits.delete(k);
  }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    let e = hits.get(req.ip);
    if (!e || now > e.reset) hits.set(req.ip, (e = { count: 0, reset: now + windowMs }));
    if (++e.count > max) {
      return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes.' });
    }
    next();
  };
}
const authLimiter = rateLimit(20, 10 * 60 * 1000);

const ADJECTIVES = ['Quiet', 'Swift', 'Clever', 'Brave', 'Sunny', 'Misty', 'Lucky', 'Calm', 'Bold', 'Witty'];
const ANIMALS = ['Fox', 'Owl', 'Panda', 'Otter', 'Tiger', 'Falcon', 'Koala', 'Lynx', 'Heron', 'Gecko'];
const pick = (arr) => arr[crypto.randomInt(arr.length)];

// ---------- pages ----------

const view = (name) => path.join(__dirname, 'views', name);
// The login page always comes first, even if this browser is still signed in.
app.get('/', (req, res) => res.redirect('/login'));
app.get('/login', (req, res) => res.sendFile(view('login.html')));
app.get('/chat', (req, res) => (currentUser(req) ? res.sendFile(view('chat.html')) : res.redirect('/login')));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// ---------- auth API ----------

// Validates sign-up style input. Returns { error, status } or { username, password, displayName }.
function validateAccount(body, fallbackName) {
  const { username, password, displayName } = body ?? {};
  if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
    return { status: 400, error: 'Username must be 3–20 letters, numbers or underscores.' };
  }
  if (/^anon_/i.test(username)) return { status: 400, error: 'Usernames starting with "anon_" are reserved.' };
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return { status: 400, error: 'Password must be 8–128 characters.' };
  }
  const name = (typeof displayName === 'string' ? displayName.trim() : '') || fallbackName || username;
  if (name.length > 30) return { status: 400, error: 'Display name must be 30 characters or fewer.' };
  if (db.findUserByUsername(username)) return { status: 409, error: 'That username is taken.' };
  return { username, password, displayName: name };
}
const isUniqueError = (err) => String(err?.message).includes('UNIQUE');

app.post('/api/signup', authLimiter, async (req, res, next) => {
  try {
    const v = validateAccount(req.body);
    if (v.error) return res.status(v.status).json({ error: v.error });

    let user;
    try {
      user = db.createUser({ ...v, passwordHash: await hashPassword(v.password) });
    } catch (err) {
      if (isUniqueError(err)) return res.status(409).json({ error: 'That username is taken.' });
      throw err;
    }
    startSession(res, user);
    broadcastPeople();
    res.json({ user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

// Anonymous user claims a real account, keeping their identity and messages.
app.post('/api/go-public', authLimiter, async (req, res, next) => {
  try {
    const token = req.cookies.sid;
    const current = currentUser(req);
    if (!current) return res.status(401).json({ error: 'Not signed in.' });
    if (!current.is_anon) return res.status(400).json({ error: 'This account is already public.' });
    if (current.owner_id) return res.status(400).json({ error: 'You’re in anonymous mode. Switch back to your account instead.' });

    const v = validateAccount(req.body, current.display_name);
    if (v.error) return res.status(v.status).json({ error: v.error });

    let user;
    try {
      user = db.makeMember(current.id, { ...v, passwordHash: await hashPassword(v.password) });
    } catch (err) {
      if (isUniqueError(err)) return res.status(409).json({ error: 'That username is taken.' });
      throw err;
    }
    if (!user) return res.status(400).json({ error: 'This account is already public.' });

    // Upgrade the session to a long-lived member session.
    db.extendSession(token, MEMBER_SESSION_MS);
    res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', secure: IS_PROD });

    // Refresh live sockets so they use the new name.
    const sockets = await io.in(`user:${user.id}`).fetchSockets();
    for (const s of sockets) Object.assign(s.data.user, user);
    const entry = online.get(user.id);
    if (entry) Object.assign(entry.user, user);

    io.to(`user:${user.id}`).emit('me', selfUser(user));
    io.emit('userUpdated', publicUser(user));
    broadcastPeople();
    for (const gid of db.groupIdsFor(user.id)) sendGroups(db.groupMemberIds(gid));
    res.json({ user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

app.post('/api/signin', authLimiter, async (req, res, next) => {
  try {
    const { username, password } = req.body ?? {};
    if (typeof username !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Enter your username and password.' });
    }
    const user = db.findUserByUsername(username.trim());
    const ok = await verifyPassword(password, user && !user.is_anon ? user.password_hash : DUMMY_HASH);
    if (!user || user.is_anon || !ok) {
      return res.status(401).json({ error: 'Incorrect username or password.' });
    }
    startSession(res, user);
    res.json({ user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

// Anonymous visits without an account were replaced by Anonymous mode for accounts (see anon.js).
app.post('/api/anonymous', (req, res) => {
  res.status(410).json({ error: 'Sign up or log in, then turn on Anonymous mode from your profile menu. The first week is free.' });
});

app.post('/api/logout', (req, res) => {
  const token = req.cookies.sid;
  if (token) {
    db.deleteSession(token);
    io.in(`session:${token}`).disconnectSockets(true);
  }
  res.clearCookie('sid');
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });
  res.json({ user: selfUser(user) });
});

// ---------- anonymous mode (7-day trial, then paid through Paystack) ----------
registerAnonRoutes(app, { io, currentUser, selfUser, rateLimit });

// ---------- calls: ICE servers ----------
// Calls work on the same computer or local network with no extra setup. To call across the
// internet, set ICE_SERVERS to a JSON list of STUN/TURN servers you trust, e.g.
// ICE_SERVERS='[{"urls":"stun:stun.example.org:3478"}]'
let ICE_SERVERS = [];
try { ICE_SERVERS = JSON.parse(process.env.ICE_SERVERS || '[]'); } catch { console.warn('ICE_SERVERS is not valid JSON; ignoring it.'); }
app.get('/api/ice', (req, res) => {
  if (!currentUser(req)) return res.status(401).json({ error: 'Not signed in.' });
  res.json({ iceServers: ICE_SERVERS });
});

// ---------- images ----------

const uploadLimiter = rateLimit(80, 10 * 60 * 1000);

app.post(
  '/api/upload',
  uploadLimiter,
  express.raw({ type: () => true, limit: MAX_IMAGE_BYTES }),
  (req, res) => {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    const ext = sniffMedia(req.body);
    if (!ext) return res.status(400).json({ error: 'Only PNG, JPEG, GIF or WebP images (or voice notes) are supported.' });
    const name = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(db.uploadsDir, name), req.body);
    db.addUpload(name, user.id);
    res.json({ name, kind: IMAGE_EXTS.has(ext) ? 'image' : 'audio' });
  }
);

// Files are only visible to signed-in users who can see the message or story they belong to.
app.get('/uploads/:name', (req, res) => {
  const user = currentUser(req);
  if (!user) return res.sendStatus(401);
  const { name } = req.params;
  const upload = MEDIA_NAME_RE.test(name) && db.getUpload(name);
  if (!upload) return res.sendStatus(404);
  const msg = db.messageByMedia(name);
  const story = db.storyByImage(name);
  // profile pictures and photos on posts, listings and events are visible to everyone signed in
  let allowed = upload.user_id === user.id || db.isAvatar(name) || db.isAttachment(name);
  if (msg) {
    allowed ||= msg.room_id != null || msg.recipient_id === user.id
      || (msg.group_id != null && db.isGroupMember(msg.group_id, user.id));
  }
  if (story) allowed ||= story.expires_at > Date.now();
  if (!allowed) return res.sendStatus(404);
  res.set({
    'Content-Type': MEDIA_MIME[extOf(name)],
    'Cache-Control': 'private, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
  });
  res.sendFile(path.join(db.uploadsDir, name));
});

app.use((err, req, res, _next) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'That image is too big. The limit is 5 MB.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

// ---------- realtime chat ----------

const online = new Map(); // userId -> { user, sockets }

function peopleList() {
  const people = db.listRegisteredUsers().map((u) => ({
    ...publicUser(u),
    online: online.has(u.id),
    lastSeen: online.has(u.id) ? null : u.last_seen ?? null,
  }));
  for (const { user } of online.values()) {
    if (user.is_anon) people.push({ ...publicUser(user), online: true });
  }
  return people;
}
const broadcastPeople = () => io.emit('people', peopleList());
const broadcastStories = () => io.emit('stories', db.activeStories());

// ----- message visibility -----

function canSeeMessage(row, uid) {
  if (row.room_id != null) return true;
  if (row.group_id != null) return db.isGroupMember(row.group_id, uid);
  return row.sender_id === uid || row.recipient_id === uid;
}
// Everyone who can see a message (to broadcast edits, deletes and reactions).
function messageAudience(row) {
  if (row.room_id != null) return io;
  if (row.group_id != null) return io.to(`group:${row.group_id}`);
  return io.to(`user:${row.sender_id}`).to(`user:${row.recipient_id}`);
}
// True if a message row belongs to conversation `c` (as resolved for user `uid`).
function rowInConv(row, c, uid) {
  if (c.type === 'room') return row.room_id === c.id;
  if (c.type === 'group') return row.group_id === c.id;
  return row.room_id == null && row.group_id == null
    && ((row.sender_id === uid && row.recipient_id === c.id) || (row.sender_id === c.id && row.recipient_id === uid));
}
// Read receipts are kept for DMs and groups only (public rooms have no receipts).
const readKey = (c, uid) => (c.type === 'dm' ? `dm:${Math.min(c.id, uid)}-${Math.max(c.id, uid)}`
  : c.type === 'group' ? `group:${c.id}` : null);

// ----- call helpers -----
const CALL_RING_MS = 35 * 1000;
const calls = new Map(); // callId -> call
const userCall = new Map(); // userId -> callId (busy check)

function endCall(call, reason) {
  if (!calls.has(call.id)) return;
  calls.delete(call.id);
  clearTimeout(call.timer);
  for (const uid of [call.callerId, call.calleeId]) if (userCall.get(uid) === call.id) userCall.delete(uid);
  const both = io.to(`user:${call.callerId}`).to(`user:${call.calleeId}`);
  both.emit('call:ended', { callId: call.id, reason });

  // Log the call in the DM, like phone apps do.
  const label = call.kind === 'video' ? 'Video call' : 'Audio call';
  let body;
  if (call.connectedAt) {
    const secs = Math.round((Date.now() - call.connectedAt) / 1000);
    body = `📞 ${label} · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  } else {
    body = reason === 'declined' ? `📞 ${label} declined` : `📞 Missed ${label.toLowerCase()} from ${call.callerName}`;
  }
  both.emit('message', db.addMessage({ senderId: call.callerId, recipientId: call.calleeId, body, system: true }));
}

// ----- group calls (mesh WebRTC: everyone connects to everyone, so keep it small) -----
const GROUP_CALL_MAX = 8;
const groupCalls = new Map(); // groupId -> call
const groupCallById = new Map(); // callId -> call
const inGroupCall = new Map(); // userId -> callId
const inRandom = new Map(); // userId -> socketId, while looking for or in an Anon Call
const isBusy = (uid) => userCall.has(uid) || inGroupCall.has(uid) || inRandom.has(uid);
// call: { id, groupId, kind, starterId, startedAt, everConnected, participants: Map(socketId -> publicUser) }

const groupCallStatus = (gc) => ({
  groupId: gc.groupId, callId: gc.id, kind: gc.kind,
  userIds: [...new Set([...gc.participants.values()].map((u) => u.id))],
});
function broadcastGroupCall(gid) {
  const gc = groupCalls.get(gid);
  io.to(`group:${gid}`).emit('gcall:status', gc ? groupCallStatus(gc) : { groupId: gid, callId: null });
}

function endGroupCall(gc) {
  if (!groupCallById.has(gc.id)) return;
  groupCalls.delete(gc.groupId);
  groupCallById.delete(gc.id);
  clearTimeout(gc.idleTimer);
  for (const u of gc.participants.values()) if (inGroupCall.get(u.id) === gc.id) inGroupCall.delete(u.id);
  broadcastGroupCall(gc.groupId);
  if (!db.getGroup(gc.groupId)) return;
  const secs = Math.round((Date.now() - gc.startedAt) / 1000);
  const label = gc.kind === 'video' ? 'Group video call' : 'Group audio call';
  const body = gc.everConnected
    ? `📹 ${label} ended · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`
    : `📹 ${label} ended · no one joined`;
  groupNotice(gc.groupId, gc.starterId, body);
}

function leaveGroupCallSocket(socketId) {
  for (const gc of groupCallById.values()) {
    const user = gc.participants.get(socketId);
    if (!user) continue;
    gc.participants.delete(socketId);
    if (inGroupCall.get(user.id) === gc.id) inGroupCall.delete(user.id);
    for (const sid of gc.participants.keys()) io.to(sid).emit('gcall:peer-left', { callId: gc.id, socketId });
    if (!gc.participants.size) endGroupCall(gc);
    else broadcastGroupCall(gc.groupId);
  }
}

// When someone leaves or is removed from a group, drop them from its call too.
function dropUserFromGroupCall(gid, uid) {
  const gc = groupCalls.get(gid);
  if (!gc) return;
  for (const [sid, u] of gc.participants) {
    if (u.id !== uid) continue;
    io.to(sid).emit('gcall:kicked', { callId: gc.id });
    leaveGroupCallSocket(sid);
  }
}

// ----- Anon Call: random 1:1 audio/video calls between people in anonymous mode -----
// entry: { sid, uid, account, kind, user }   match: { id, kind, a: entry, b: entry }
const randomQueue = { audio: [], video: [] };
const randomMatch = new Map(); // socketId -> match
const recentlySkipped = new Map(); // socketId -> { sid, until }: don't re-match them right away
const RANDOM_REMATCH_MS = 20 * 1000;

const wasRecent = (a, b) => [[a, b], [b, a]].some(([x, y]) => {
  const r = recentlySkipped.get(x.sid);
  return r && r.sid === y.sid && r.until > Date.now();
});

function broadcastRandomCount() {
  const waiting = { audio: randomQueue.audio.length, video: randomQueue.video.length };
  const inCalls = new Set([...randomMatch.values()].map((m) => m.id)).size * 2;
  io.emit('rcall:count', { waiting, inCalls });
}

function dequeueRandom(sid) {
  for (const q of Object.values(randomQueue)) {
    const i = q.findIndex((e) => e.sid === sid);
    if (i >= 0) q.splice(i, 1);
  }
}

// Put someone in the queue, or pair them with the first suitable person already waiting.
function enqueueRandom(entry) {
  const q = randomQueue[entry.kind];
  const i = q.findIndex((o) => o.account !== entry.account && !wasRecent(o, entry) && !db.isBlockedEitherWay(o.uid, entry.uid));
  if (i < 0) {
    q.push(entry);
    io.to(entry.sid).emit('rcall:waiting', { kind: entry.kind });
    return broadcastRandomCount();
  }
  const [other] = q.splice(i, 1);
  const match = { id: crypto.randomUUID(), kind: entry.kind, a: other, b: entry };
  randomMatch.set(other.sid, match);
  randomMatch.set(entry.sid, match);
  // the one who waited longest makes the WebRTC offer
  io.to(other.sid).emit('rcall:matched', { matchId: match.id, kind: match.kind, peer: entry.user, role: 'caller' });
  io.to(entry.sid).emit('rcall:matched', { matchId: match.id, kind: match.kind, peer: other.user, role: 'callee' });
  broadcastRandomCount();
}

// End the match `sid` is in. The other person is told and goes back in the queue.
function endRandomMatch(sid, reason) {
  const m = randomMatch.get(sid);
  if (!m) return;
  randomMatch.delete(m.a.sid);
  randomMatch.delete(m.b.sid);
  const other = m.a.sid === sid ? m.b : m.a;
  const until = Date.now() + RANDOM_REMATCH_MS;
  recentlySkipped.set(sid, { sid: other.sid, until });
  recentlySkipped.set(other.sid, { sid, until });
  io.to(other.sid).emit('rcall:ended', { matchId: m.id, reason });
  enqueueRandom(other);
}

// Stop looking / leave the call completely.
function leaveRandom(sid, uid, reason = 'left') {
  dequeueRandom(sid);
  endRandomMatch(sid, reason);
  recentlySkipped.delete(sid);
  if (inRandom.get(uid) === sid) inRandom.delete(uid);
  broadcastRandomCount();
}

// ----- group chat helpers -----
const GROUP_NAME_MAX = 40;
const GROUP_MAX_MEMBERS = 50;
const cleanGroupName = (name) => (typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '');
const sendGroups = (userIds) => {
  for (const uid of new Set(userIds)) io.to(`user:${uid}`).emit('groups', db.groupsFor(uid));
};
const groupNotice = (gid, actorId, text) =>
  io.to(`group:${gid}`).emit('message', db.addMessage({ groupId: gid, senderId: actorId, body: text, system: true }));
// Validates a list of user ids to add to a group. Returns { users } or { error }.
function pickUsers(ids, me) {
  const unique = [...new Set((Array.isArray(ids) ? ids : []).map(Number))].filter((id) => Number.isInteger(id) && id !== me.id);
  const users = unique.map((id) => db.getUser(id));
  if (users.some((u) => !u)) return { error: 'Some of those people could not be found.' };
  return { users };
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// Resolve a conversation reference sent by the client: { type: 'room' | 'dm', id }
function resolveConv(conv, me) {
  if (!conv || typeof conv !== 'object') return null;
  const id = Number(conv.id);
  if (!Number.isInteger(id)) return null;
  if (conv.type === 'room') return db.getRoom(id) ? { type: 'room', id } : null;
  if (conv.type === 'group') return db.isGroupMember(id, me.id) ? { type: 'group', id } : null;
  if (conv.type === 'dm' && id !== me.id) return db.getUser(id) ? { type: 'dm', id } : null;
  return null;
}

io.use((socket, next) => {
  const token = parseCookies(socket.handshake.headers.cookie).sid;
  const user = token && enforceAccess(token, db.getSessionUser(token));
  if (!user) return next(new Error('unauthorized'));
  socket.data.user = user;
  socket.data.token = token;
  next();
});

io.on('connection', (socket) => {
  const me = socket.data.user;
  socket.join([`user:${me.id}`, `session:${socket.data.token}`, ...db.groupIdsFor(me.id).map((g) => `group:${g}`)]);

  const entry = online.get(me.id) ?? { user: me, sockets: 0 };
  entry.sockets++;
  online.set(me.id, entry);

  // Why a DM, call or friend request between you and `otherId` is refused.
  const blockedMessage = (otherId) => (db.blockedIds(me.id).includes(otherId)
    ? 'You blocked this person. Unblock them first.'
    : 'You can’t contact this person.');

  socket.emit('init', { me: selfUser(me), rooms: db.listRooms(), people: peopleList(), stories: db.activeStories(), friends: db.friendsFor(me.id), groups: db.groupsFor(me.id),
    blocks: db.blockedIds(me.id),
    groupCalls: db.groupIdsFor(me.id).filter((g) => groupCalls.has(g)).map((g) => groupCallStatus(groupCalls.get(g))),
  });
  if (entry.sockets === 1) broadcastPeople();

  const ackFn = (ack) => (typeof ack === 'function' ? ack : () => {});

  // simple per-socket flood protection
  let sent = [];
  const allowMessage = () => {
    const now = Date.now();
    sent = sent.filter((t) => now - t < 5000);
    if (sent.length >= 8) return false;
    sent.push(now);
    return true;
  };

  // news feed, pages, events and marketplace
  registerSocial(socket, { io, me, ackFn, allowMessage, ownedUpload, IMAGE_EXTS });

  const historyPage = (c, opts) => (c.type === 'room' ? db.roomHistory(c.id, opts)
    : c.type === 'group' ? db.groupHistory(c.id, opts)
      : db.dmHistory(me.id, c.id, opts));

  // The newest page of a conversation, plus read receipts.
  socket.on('history', (conv, ack) => {
    const c = resolveConv(conv, me);
    if (!c) return ackFn(ack)({ error: 'Conversation not found.' });
    const { messages, hasMore } = historyPage(c);
    const key = readKey(c, me.id);
    const reads = key ? db.readsFor(key).filter((r) => r.userId !== me.id) : [];
    ackFn(ack)({ messages, hasMore, reads });
  });

  // An older page, loaded when you scroll up: payload { conv, before: messageId }
  socket.on('olderMessages', (payload, ack) => {
    const reply = ackFn(ack);
    const c = resolveConv(payload?.conv, me);
    const before = Number(payload?.before);
    if (!c) return reply({ error: 'Conversation not found.' });
    if (!Number.isInteger(before) || before < 1) return reply({ error: 'Bad request.' });
    reply(historyPage(c, { before }));
  });

  socket.on('message', (payload, ack) => {
    const reply = ackFn(ack);
    const c = resolveConv(payload?.conv, me);
    if (!c) return reply({ error: 'Conversation not found.' });
    const body = typeof payload.body === 'string' ? payload.body.trim() : '';
    let image = null;
    let audio = null;
    let audioMs = null;
    if (payload.image != null) {
      if (!ownedUpload(payload.image, me.id, IMAGE_EXTS)) return reply({ error: 'Image not found. Try attaching it again.' });
      image = payload.image;
    }
    if (payload.audio != null) {
      if (!ownedUpload(payload.audio, me.id, AUDIO_EXTS)) return reply({ error: 'Voice note not found. Try recording again.' });
      audio = payload.audio;
      audioMs = Math.round(Math.min(Math.max(Number(payload.audioMs) || 0, 0), MAX_VOICE_MS));
    }
    if (image && audio) return reply({ error: 'Send the image and the voice note separately.' });
    if (!body && !image && !audio) return reply({ error: 'Message is empty.' });
    if (body.length > MAX_MESSAGE) return reply({ error: `Messages are limited to ${MAX_MESSAGE} characters.` });
    if (c.type === 'dm' && db.isBlockedEitherWay(me.id, c.id)) return reply({ error: blockedMessage(c.id) });

    // a reply must quote a real, visible message from the same conversation
    let replyTo = null;
    if (payload.replyTo != null) {
      const quoted = db.getMessageRow(Number(payload.replyTo));
      if (!quoted || quoted.system || quoted.deleted || !rowInConv(quoted, c, me.id)) {
        return reply({ error: 'The message you replied to is no longer available.' });
      }
      replyTo = quoted.id;
    }
    if (!allowMessage()) return reply({ error: 'Slow down a little — you are sending too fast.' });

    const fields = { senderId: me.id, body, image, audio, audioMs, replyTo };
    if (c.type === 'room') {
      io.emit('message', db.addMessage({ ...fields, roomId: c.id }));
    } else if (c.type === 'group') {
      io.to(`group:${c.id}`).emit('message', db.addMessage({ ...fields, groupId: c.id }));
    } else {
      const msg = db.addMessage({ ...fields, recipientId: c.id });
      io.to(`user:${me.id}`).to(`user:${c.id}`).emit('message', msg);
    }
    reply({ ok: true });
  });

  socket.on('typing', (conv) => {
    const c = resolveConv(conv, me);
    if (!c) return;
    const who = { id: me.id, displayName: me.display_name };
    if (c.type === 'room') socket.broadcast.emit('typing', { conv: c, user: who });
    else if (c.type === 'group') socket.to(`group:${c.id}`).emit('typing', { conv: c, user: who });
    else if (!db.isBlockedEitherWay(me.id, c.id)) io.to(`user:${c.id}`).emit('typing', { conv: { type: 'dm', id: me.id }, user: who });
  });

  // ----- profile picture -----

  socket.on('setAvatar', async (name, ack) => {
    const reply = ackFn(ack);
    if (name != null && !ownedUpload(name, me.id, IMAGE_EXTS)) return reply({ error: 'Photo not found. Try choosing it again.' });
    db.setAvatar(me.id, name ?? null);
    const user = db.getUser(me.id);
    // update every live copy of this user (all their tabs + presence list)
    for (const s of await io.in(`user:${me.id}`).fetchSockets()) Object.assign(s.data.user, user);
    const entry = online.get(me.id);
    if (entry) Object.assign(entry.user, user);

    io.to(`user:${me.id}`).emit('me', selfUser(user));
    io.emit('userUpdated', publicUser(user));
    broadcastPeople();
    for (const gid of db.groupIdsFor(me.id)) sendGroups(db.groupMemberIds(gid));
    reply({ ok: true, user: publicUser(user) });
  });

  // ----- reactions -----

  socket.on('react', (payload, ack) => {
    const reply = ackFn(ack);
    const msg = db.getMessageRow(Number(payload?.messageId));
    // you can only react to messages you can see
    if (!msg || msg.system || msg.deleted || !canSeeMessage(msg, me.id)) return reply({ error: 'Message not found.' });
    const emoji = payload.emoji == null ? null : String(payload.emoji);
    if (emoji !== null && !REACTIONS.has(emoji)) return reply({ error: 'Unsupported reaction.' });
    if (!allowMessage()) return reply({ error: 'Slow down a little.' });

    messageAudience(msg).emit('reaction', { messageId: msg.id, reactions: db.setReaction(msg.id, me.id, emoji) });
    reply({ ok: true });
  });

  // ----- edit & delete your own messages -----

  const ownMessage = (id) => {
    const row = db.getMessageRow(Number(id));
    return row && row.sender_id === me.id && !row.system && !row.deleted ? row : null;
  };

  socket.on('editMessage', (payload, ack) => {
    const reply = ackFn(ack);
    const row = ownMessage(payload?.messageId);
    if (!row) return reply({ error: 'You can only edit your own messages.' });
    if (row.audio) return reply({ error: 'Voice notes can’t be edited.' });
    const body = typeof payload.body === 'string' ? payload.body.trim() : '';
    if (!body && !row.image) return reply({ error: 'A message can’t be empty. Delete it instead.' });
    if (body.length > MAX_MESSAGE) return reply({ error: `Messages are limited to ${MAX_MESSAGE} characters.` });
    if (body === row.body) return reply({ ok: true });
    if (!allowMessage()) return reply({ error: 'Slow down a little.' });
    db.editMessage(row.id, body);
    messageAudience(row).emit('messageUpdated', db.getMessage(row.id));
    reply({ ok: true });
  });

  socket.on('deleteMessage', (id, ack) => {
    const reply = ackFn(ack);
    const row = ownMessage(id);
    if (!row) return reply({ error: 'You can only delete your own messages.' });
    db.deleteMessage(row.id); // its image/voice file is cleaned up by the hourly sweep
    messageAudience(row).emit('messageUpdated', db.getMessage(row.id));
    reply({ ok: true });
  });

  // ----- read receipts (DMs and groups) -----

  socket.on('read', (payload) => {
    const c = resolveConv(payload?.conv, me);
    const key = c && readKey(c, me.id);
    if (!key) return;
    const row = db.getMessageRow(Number(payload.messageId));
    if (!row) return;
    if (!rowInConv(row, c, me.id)) return;
    db.setRead(me.id, key, row.id);
    const update = { userId: me.id, messageId: row.id };
    if (c.type === 'group') socket.to(`group:${c.id}`).emit('read', { ...update, conv: { type: 'group', id: c.id } });
    else io.to(`user:${c.id}`).emit('read', { ...update, conv: { type: 'dm', id: me.id } });
  });

  // ----- group chats -----

  socket.on('createGroup', (payload, ack) => {
    const reply = ackFn(ack);
    const name = cleanGroupName(payload?.name);
    if (!name || name.length > GROUP_NAME_MAX) return reply({ error: `Group names are 1–${GROUP_NAME_MAX} characters.` });
    const picked = pickUsers(payload?.members, me);
    if (picked.error) return reply(picked);
    if (!picked.users.length) return reply({ error: 'Pick at least one person to add.' });
    if (picked.users.length + 1 > GROUP_MAX_MEMBERS) return reply({ error: `Groups can have up to ${GROUP_MAX_MEMBERS} members.` });
    if (!allowMessage()) return reply({ error: 'Slow down a little.' });

    const gid = db.createGroup(name, me.id, picked.users.map((u) => u.id));
    const all = [me.id, ...picked.users.map((u) => u.id)];
    for (const uid of all) io.in(`user:${uid}`).socketsJoin(`group:${gid}`);
    sendGroups(all);
    groupNotice(gid, me.id, `${me.display_name} created the group “${name}”`);
    reply({ group: db.groupPayload(gid) });
  });

  socket.on('groupAdd', (payload, ack) => {
    const reply = ackFn(ack);
    const gid = Number(payload?.groupId);
    if (!db.isGroupMember(gid, me.id)) return reply({ error: 'Group not found.' });
    const picked = pickUsers(payload?.userIds, me);
    if (picked.error) return reply(picked);
    const current = new Set(db.groupMemberIds(gid));
    const added = picked.users.filter((u) => !current.has(u.id));
    if (!added.length) return reply({ error: 'They are already in the group.' });
    if (current.size + added.length > GROUP_MAX_MEMBERS) return reply({ error: `Groups can have up to ${GROUP_MAX_MEMBERS} members.` });

    for (const u of added) {
      db.addGroupMember(gid, u.id);
      io.in(`user:${u.id}`).socketsJoin(`group:${gid}`);
    }
    sendGroups(db.groupMemberIds(gid));
    groupNotice(gid, me.id, `${me.display_name} added ${added.map((u) => u.display_name).join(', ')}`);
    reply({ ok: true });
  });

  socket.on('groupRemove', (payload, ack) => {
    const reply = ackFn(ack);
    const gid = Number(payload?.groupId);
    const uid = Number(payload?.userId);
    const group = db.getGroup(gid);
    if (!group || !db.isGroupMember(gid, me.id)) return reply({ error: 'Group not found.' });
    if (group.owner_id !== me.id) return reply({ error: 'Only the group admin can remove people.' });
    if (uid === me.id) return reply({ error: 'Use “Leave group” to leave.' });
    const target = db.getUser(uid);
    if (!target || !db.removeGroupMember(gid, uid)) return reply({ error: 'They are not in this group.' });

    dropUserFromGroupCall(gid, uid);
    io.in(`user:${uid}`).socketsLeave(`group:${gid}`);
    sendGroups([...db.groupMemberIds(gid), uid]);
    groupNotice(gid, me.id, `${me.display_name} removed ${target.display_name}`);
    reply({ ok: true });
  });

  socket.on('groupLeave', (gidRaw, ack) => {
    const reply = ackFn(ack);
    const gid = Number(gidRaw);
    const group = db.getGroup(gid);
    if (!group || !db.removeGroupMember(gid, me.id)) return reply({ error: 'Group not found.' });
    dropUserFromGroupCall(gid, me.id);
    io.in(`user:${me.id}`).socketsLeave(`group:${gid}`);

    const remaining = db.groupMemberIds(gid);
    if (!remaining.length) {
      db.deleteGroup(gid);
    } else {
      if (group.owner_id === me.id) db.setGroupOwner(gid, remaining[0]); // longest-standing member takes over
      groupNotice(gid, me.id, `${me.display_name} left the group`);
    }
    sendGroups([...remaining, me.id]);
    reply({ ok: true });
  });

  socket.on('groupRename', (payload, ack) => {
    const reply = ackFn(ack);
    const gid = Number(payload?.groupId);
    if (!db.isGroupMember(gid, me.id)) return reply({ error: 'Group not found.' });
    const name = cleanGroupName(payload?.name);
    if (!name || name.length > GROUP_NAME_MAX) return reply({ error: `Group names are 1–${GROUP_NAME_MAX} characters.` });
    db.renameGroup(gid, name);
    sendGroups(db.groupMemberIds(gid));
    groupNotice(gid, me.id, `${me.display_name} renamed the group to “${name}”`);
    reply({ ok: true });
  });

  // ----- friends -----
  // payload: { action: 'request' | 'accept' | 'decline' | 'cancel' | 'remove', userId }

  socket.on('friend', (payload, ack) => {
    const reply = ackFn(ack);
    const otherId = Number(payload?.userId);
    const other = Number.isInteger(otherId) && otherId !== me.id ? db.getUser(otherId) : null;
    if (!other) return reply({ error: 'User not found.' });
    if (me.is_anon) return reply({ error: me.owner_id ? 'Switch off anonymous mode to add friends.' : 'Go public (create an account) to add friends.', needsAccount: true });
    if (other.is_anon) return reply({ error: 'Anonymous users can’t be added as friends.' });
    if (payload.action === 'request' && db.isBlockedEitherWay(me.id, other.id)) return reply({ error: blockedMessage(other.id) });

    const row = db.getFriendship(me.id, other.id);
    const incoming = row && row.status === 'pending' && row.addressee_id === me.id;
    const outgoing = row && row.status === 'pending' && row.requester_id === me.id;
    let notice = null;

    switch (payload.action) {
      case 'request':
        if (row?.status === 'accepted') return reply({ error: 'You are already friends.' });
        if (outgoing) return reply({ error: 'Friend request already sent.' });
        if (!allowMessage()) return reply({ error: 'Slow down a little.' });
        if (incoming) {
          // they already asked you, so this accepts it
          db.acceptFriendRequest(other.id, me.id);
          notice = 'accepted';
        } else {
          db.addFriendRequest(me.id, other.id);
          notice = 'request';
        }
        break;
      case 'accept':
        if (!incoming) return reply({ error: 'No friend request to accept.' });
        db.acceptFriendRequest(other.id, me.id);
        notice = 'accepted';
        break;
      case 'decline':
        if (!incoming) return reply({ error: 'No friend request to decline.' });
        db.deleteFriendship(other.id, me.id, 'pending');
        break;
      case 'cancel':
        if (!outgoing) return reply({ error: 'No friend request to cancel.' });
        db.deleteFriendship(me.id, other.id, 'pending');
        break;
      case 'remove':
        if (row?.status !== 'accepted') return reply({ error: 'You are not friends.' });
        db.deleteFriendship(row.requester_id, row.addressee_id, 'accepted');
        break;
      default:
        return reply({ error: 'Unknown action.' });
    }

    io.to(`user:${me.id}`).emit('friends', db.friendsFor(me.id));
    io.to(`user:${other.id}`).emit('friends', db.friendsFor(other.id));
    if (notice) {
      io.to(`user:${other.id}`).emit('friendNotice', { type: notice, from: { id: me.id, displayName: me.display_name } });
    }
    reply({ ok: true });
  });

  // ----- block & report -----

  const sendBlocks = () => io.to(`user:${me.id}`).emit('blocks', db.blockedIds(me.id));

  // payload: { userId, blocked: true | false }
  socket.on('block', (payload, ack) => {
    const reply = ackFn(ack);
    const otherId = Number(payload?.userId);
    const other = Number.isInteger(otherId) && otherId !== me.id ? db.getUser(otherId) : null;
    if (!other) return reply({ error: 'User not found.' });
    if (payload.blocked) {
      db.blockUser(me.id, other.id);
      // blocking also ends any friendship or pending request between you
      const row = db.getFriendship(me.id, other.id);
      if (row) {
        db.deleteFriendship(row.requester_id, row.addressee_id, row.status);
        io.to(`user:${me.id}`).emit('friends', db.friendsFor(me.id));
        io.to(`user:${other.id}`).emit('friends', db.friendsFor(other.id));
      }
      // and hangs up a 1:1 call between you
      for (const call of calls.values()) {
        const ids = [call.callerId, call.calleeId];
        if (ids.includes(me.id) && ids.includes(other.id)) endCall(call, 'ended');
      }
    } else {
      db.unblockUser(me.id, other.id);
    }
    sendBlocks();
    reply({ ok: true });
  });

  const REPORT_REASONS = new Set(['spam', 'harassment', 'hate', 'violence', 'sexual', 'impersonation', 'other']);
  // payload: { userId, messageId?, reason, details? }
  socket.on('report', (payload, ack) => {
    const reply = ackFn(ack);
    const otherId = Number(payload?.userId);
    const other = Number.isInteger(otherId) && otherId !== me.id ? db.getUser(otherId) : null;
    if (!other) return reply({ error: 'User not found.' });
    const reason = String(payload.reason ?? '');
    if (!REPORT_REASONS.has(reason)) return reply({ error: 'Pick a reason for the report.' });
    const details = typeof payload.details === 'string' ? payload.details.trim().slice(0, 1000) : '';
    let message = null;
    if (payload.messageId != null) {
      message = db.getMessageRow(Number(payload.messageId));
      if (!message || message.sender_id !== other.id || !canSeeMessage(message, me.id)) return reply({ error: 'Message not found.' });
    }
    if (db.countRecentReports(me.id, DAY) >= 20) return reply({ error: 'You have sent a lot of reports today. Please try again tomorrow.' });

    const id = db.addReport({
      reporterId: me.id, reportedId: other.id, reportedName: other.display_name,
      messageId: message?.id ?? null, messageBody: message ? message.body || (message.image ? '[image]' : message.audio ? '[voice note]' : '') : null,
      reason, details: details || null,
    });
    console.log(`[report #${id}] ${me.display_name} (#${me.id}) reported ${other.display_name} (#${other.id}) for ${reason}${message ? ` · message #${message.id}` : ''}`);
    reply({ ok: true });
  });

  // ----- stories (visible to everyone for 24 hours) -----

  socket.on('postStory', (payload, ack) => {
    const reply = ackFn(ack);
    if (!allowMessage()) return reply({ error: 'Slow down a little — you are posting too fast.' });
    if (db.countUserStories(me.id) >= MAX_ACTIVE_STORIES) {
      return reply({ error: `You can have up to ${MAX_ACTIVE_STORIES} stories at once. Delete one first.` });
    }
    const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
    if (payload?.kind === 'text') {
      if (!text) return reply({ error: 'Write something for your story.' });
      if (text.length > 300) return reply({ error: 'Text stories are limited to 300 characters.' });
      const bg = STORY_BGS.has(payload.bg) ? payload.bg : 'indigo';
      db.addStory({ userId: me.id, kind: 'text', text, bg, ttlMs: STORY_TTL_MS });
    } else if (payload?.kind === 'image') {
      if (!ownedUpload(payload.image, me.id, IMAGE_EXTS)) return reply({ error: 'Photo not found. Try choosing it again.' });
      if (text.length > 200) return reply({ error: 'Captions are limited to 200 characters.' });
      db.addStory({ userId: me.id, kind: 'image', text: text || null, image: payload.image, ttlMs: STORY_TTL_MS });
    } else {
      return reply({ error: 'Unknown story type.' });
    }
    broadcastStories();
    reply({ ok: true });
  });

  socket.on('deleteStory', (id, ack) => {
    if (!db.deleteStory(Number(id), me.id)) return ackFn(ack)({ error: 'Story not found.' });
    broadcastStories();
    ackFn(ack)({ ok: true });
  });

  socket.on('viewStory', (id) => {
    const story = db.getStory(Number(id));
    if (story && story.user_id !== me.id) db.addStoryView(story.id, me.id);
  });

  socket.on('storyViewers', (id, ack) => {
    const story = db.getStory(Number(id));
    if (!story || story.user_id !== me.id) return ackFn(ack)({ error: 'Only the owner can see who viewed a story.' });
    ackFn(ack)({ viewers: db.storyViewers(story.id) });
  });

  socket.on('createRoom', (name, ack) => {
    const reply = ackFn(ack);
    const clean = typeof name === 'string' ? name.trim().toLowerCase().replace(/\s+/g, '-') : '';
    if (!ROOM_RE.test(clean)) {
      return reply({ error: 'Room names are 2–24 letters, numbers, dashes or underscores.' });
    }
    try {
      const room = db.createRoom(clean, me.id);
      io.emit('room', room);
      reply({ room });
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) return reply({ error: 'A room with that name already exists.' });
      console.error(err);
      reply({ error: 'Could not create room.' });
    }
  });

  // ----- 1:1 audio/video calls (WebRTC; the server only relays signaling) -----

  const myCall = (callId) => {
    const call = calls.get(callId);
    return call && (call.callerId === me.id || call.calleeId === me.id) ? call : null;
  };

  socket.on('call:invite', (payload, ack) => {
    const reply = ackFn(ack);
    const kind = payload?.kind === 'video' ? 'video' : 'audio';
    const toId = Number(payload?.to);
    const callee = Number.isInteger(toId) && toId !== me.id ? db.getUser(toId) : null;
    if (!callee) return reply({ error: 'User not found.' });
    if (db.isBlockedEitherWay(me.id, callee.id)) return reply({ error: blockedMessage(callee.id) });
    if (!online.has(callee.id)) return reply({ error: `${callee.display_name} is offline right now.` });
    if (isBusy(me.id)) return reply({ error: 'You are already in a call.' });
    if (isBusy(callee.id)) return reply({ error: `${callee.display_name} is on another call.` });

    const call = {
      id: crypto.randomUUID(), kind,
      callerId: me.id, callerSocket: socket.id, callerName: me.display_name,
      calleeId: callee.id, calleeSocket: null, connectedAt: null,
    };
    call.timer = setTimeout(() => endCall(call, 'no-answer'), CALL_RING_MS);
    calls.set(call.id, call);
    userCall.set(me.id, call.id);
    userCall.set(callee.id, call.id);
    io.to(`user:${callee.id}`).emit('call:incoming', { callId: call.id, kind, from: publicUser(me) });
    reply({ callId: call.id });
  });

  socket.on('call:accept', (callId, ack) => {
    const call = myCall(callId);
    if (!call || call.calleeId !== me.id || call.calleeSocket) return ackFn(ack)({ error: 'This call is no longer available.' });
    clearTimeout(call.timer);
    call.calleeSocket = socket.id;
    call.connectedAt = Date.now();
    io.to(call.callerSocket).emit('call:accepted', { callId: call.id });
    socket.to(`user:${me.id}`).emit('call:taken', { callId: call.id }); // stop ringing in your other tabs
    ackFn(ack)({ ok: true });
  });

  socket.on('call:decline', (callId) => {
    const call = myCall(callId);
    if (call && call.calleeId === me.id && !call.calleeSocket) endCall(call, 'declined');
  });

  socket.on('call:end', (callId) => {
    const call = myCall(callId);
    if (call) endCall(call, call.calleeSocket ? 'ended' : 'cancelled');
  });

  // Relay SDP offers/answers and ICE candidates between the two connected sockets only.
  socket.on('call:signal', (payload) => {
    const call = myCall(payload?.callId);
    if (!call || !call.calleeSocket || !payload.data || typeof payload.data !== 'object') return;
    if (JSON.stringify(payload.data).length > 20000) return;
    const mineIsCaller = socket.id === call.callerSocket;
    if (!mineIsCaller && socket.id !== call.calleeSocket) return;
    io.to(mineIsCaller ? call.calleeSocket : call.callerSocket).emit('call:signal', { callId: call.id, data: payload.data });
  });

  // ----- group calls -----

  socket.on('gcall:start', (payload, ack) => {
    const reply = ackFn(ack);
    const gid = Number(payload?.groupId);
    const group = db.getGroup(gid);
    if (!group || !db.isGroupMember(gid, me.id)) return reply({ error: 'Group not found.' });
    const existing = groupCalls.get(gid);
    if (existing) return reply({ callId: existing.id, kind: existing.kind }); // already running: just join
    if (isBusy(me.id)) return reply({ error: 'You are already in a call.' });
    if (!allowMessage()) return reply({ error: 'Slow down a little.' });

    const kind = payload?.kind === 'audio' ? 'audio' : 'video';
    const gc = {
      id: crypto.randomUUID(), groupId: gid, kind, starterId: me.id,
      startedAt: Date.now(), everConnected: false, participants: new Map(),
    };
    // if nobody (not even the starter) ends up joining, clean up
    gc.idleTimer = setTimeout(() => { if (!gc.participants.size) endGroupCall(gc); }, 60 * 1000);
    groupCalls.set(gid, gc);
    groupCallById.set(gc.id, gc);

    groupNotice(gid, me.id, `${me.display_name} started a group ${kind} call`);
    io.to(`group:${gid}`).except(`user:${me.id}`).emit('gcall:ring', {
      callId: gc.id, groupId: gid, groupName: group.name, kind, from: publicUser(me),
    });
    broadcastGroupCall(gid);
    reply({ callId: gc.id, kind });
  });

  socket.on('gcall:join', (callId, ack) => {
    const reply = ackFn(ack);
    const gc = groupCallById.get(callId);
    if (!gc || !db.isGroupMember(gc.groupId, me.id)) return reply({ error: 'This call has ended.' });
    if (isBusy(me.id)) return reply({ error: 'You are already in a call (maybe in another tab).' });
    if (gc.participants.size >= GROUP_CALL_MAX) return reply({ error: `This call is full (${GROUP_CALL_MAX} people max).` });

    const peers = [...gc.participants].map(([socketId, user]) => ({ socketId, user }));
    const meUser = publicUser(me);
    gc.participants.set(socket.id, meUser);
    inGroupCall.set(me.id, gc.id);
    clearTimeout(gc.idleTimer);
    if (gc.participants.size > 1) gc.everConnected = true;

    // Existing people wait for the newcomer's offer; the newcomer calls each of them.
    for (const { socketId } of peers) io.to(socketId).emit('gcall:peer-joined', { callId: gc.id, socketId: socket.id, user: meUser });
    socket.to(`user:${me.id}`).emit('gcall:taken', { callId: gc.id }); // stop ringing in your other tabs
    broadcastGroupCall(gc.groupId);
    reply({ ok: true, groupId: gc.groupId, kind: gc.kind, startedAt: gc.startedAt, peers });
  });

  // Relay offers/answers/ICE/mic-camera state between two participants of the same call.
  socket.on('gcall:signal', (payload) => {
    const gc = groupCallById.get(payload?.callId);
    if (!gc || !gc.participants.has(socket.id) || !gc.participants.has(payload.to)) return;
    if (!payload.data || typeof payload.data !== 'object' || JSON.stringify(payload.data).length > 20000) return;
    io.to(payload.to).emit('gcall:signal', {
      callId: gc.id, from: socket.id, fromUser: gc.participants.get(socket.id), data: payload.data,
    });
  });

  socket.on('gcall:leave', () => leaveGroupCallSocket(socket.id));

  // ----- Anon Call (random strangers; only for people in anonymous mode) -----

  socket.on('rcall:join', (payload, ack) => {
    const reply = ackFn(ack);
    if (!me.owner_id) return reply({ error: 'Turn on anonymous mode to use Anon Call.', needsAnon: true });
    const kind = payload?.kind === 'video' ? 'video' : 'audio';
    const mine = inRandom.get(me.id);
    if (mine && mine !== socket.id) return reply({ error: 'You’re already using Anon Call in another tab.' });
    if (!mine && isBusy(me.id)) return reply({ error: 'You are already in a call.' });
    if (!allowMessage()) return reply({ error: 'Slow down a little.' });
    dequeueRandom(socket.id);
    endRandomMatch(socket.id, 'skipped');
    inRandom.set(me.id, socket.id);
    reply({ ok: true });
    enqueueRandom({ sid: socket.id, uid: me.id, account: me.owner_id, kind, user: publicUser(me) });
  });

  // Skip this person and look for someone else.
  socket.on('rcall:next', (ack) => {
    const reply = ackFn(ack);
    const m = randomMatch.get(socket.id);
    if (!m) return reply({ error: 'You’re not in a call.' });
    if (!allowMessage()) return reply({ error: 'Slow down a little.' });
    const entry = m.a.sid === socket.id ? m.a : m.b;
    endRandomMatch(socket.id, 'skipped');
    reply({ ok: true });
    enqueueRandom(entry);
  });

  socket.on('rcall:leave', () => leaveRandom(socket.id, me.id));

  socket.on('rcall:count', (ack) => ackFn(ack)({
    waiting: { audio: randomQueue.audio.length, video: randomQueue.video.length },
    inCalls: new Set([...randomMatch.values()].map((m) => m.id)).size * 2,
  }));

  // Relay offers/answers/ICE between the two people in the same match only.
  socket.on('rcall:signal', (payload) => {
    const m = randomMatch.get(socket.id);
    if (!m || m.id !== payload?.matchId || !payload.data || typeof payload.data !== 'object') return;
    if (JSON.stringify(payload.data).length > 20000) return;
    io.to(m.a.sid === socket.id ? m.b.sid : m.a.sid).emit('rcall:signal', { matchId: m.id, data: payload.data });
  });

  socket.on('disconnect', () => {
    leaveRandom(socket.id, me.id);
    leaveGroupCallSocket(socket.id);
    for (const call of calls.values()) {
      if (call.callerSocket === socket.id || call.calleeSocket === socket.id) endCall(call, 'disconnected');
    }
    const e = online.get(me.id);
    if (!e) return;
    if (--e.sockets <= 0) {
      online.delete(me.id);
      db.setLastSeen(me.id);
      broadcastPeople();
    }
  });
});

setInterval(() => {
  db.purgeExpiredSessions();
  if (db.purgeExpiredStories()) broadcastStories();
  db.removeOrphanUploads(DAY); // files uploaded but never sent, and photos from expired stories
}, 10 * 60 * 1000).unref();

// HOST=127.0.0.1 on a server keeps the app private behind the HTTPS proxy (see deploy/).
const HOST = process.env.HOST || undefined;
server.listen(PORT, HOST, () => console.log(`TextUG running at http://${HOST || 'localhost'}:${PORT}`));
