// Calls: 1:1 audio/video calls, group calls and Anon Call (random strangers).
// Audio and video go directly between browsers (WebRTC); the server only passes the connection
// setup along. Call state lives in Postgres, and "is that tab still there?" is answered by the
// realtime service's online list, because serverless functions don't keep memory between requests.
import { sql } from '../db.js';
import * as store from '../store.js';
import { on } from '../rpc.js';
import { publicUser } from '../auth.js';
import { newId } from '../realtime.js';
import { CALL_RING_MS, GROUP_CALL_MAX, RANDOM_REMATCH_MS } from '../config.js';

const now = () => Date.now();
const tabOnline = (online, userId, conn) => !!conn && !!online.get(userId)?.has(conn);
const fmt = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

// ---------- 1:1 calls ----------

// A ringing call lasts CALL_RING_MS; a connected one lasts while both tabs are online.
const callAlive = (call, online) => (call.connected_at
  ? tabOnline(online, call.caller_id, call.caller_conn) && tabOnline(online, call.callee_id, call.callee_conn)
  : now() - call.created_at < CALL_RING_MS + 5000 && tabOnline(online, call.caller_id, call.caller_conn));

async function endCall(io, call, reason) {
  const gone = await sql.run('DELETE FROM calls WHERE id = ?', [call.id]);
  if (!gone.rowCount) return; // someone else ended it already
  io.to(`user:${call.caller_id}`).to(`user:${call.callee_id}`).emit('call:ended', { callId: call.id, reason });
  // Log the call in the DM, like phone apps do.
  const label = call.kind === 'video' ? 'Video call' : 'Audio call';
  const body = call.connected_at ? `📞 ${label} · ${fmt(now() - call.connected_at)}`
    : reason === 'declined' ? `📞 ${label} declined` : `📞 Missed ${label.toLowerCase()} from ${call.caller_name}`;
  const msg = await store.addMessage({ senderId: call.caller_id, recipientId: call.callee_id, body, system: true });
  io.to(`user:${call.caller_id}`).to(`user:${call.callee_id}`).emit('message', msg);
}

export async function endCallsBetween(io, a, b) {
  const rows = await sql.all('SELECT * FROM calls WHERE (caller_id = ? AND callee_id = ?) OR (caller_id = ? AND callee_id = ?)', [a, b, b, a]);
  for (const call of rows) await endCall(io, call, 'ended');
}

// True if this person is in a live call of any kind. Leftovers from closed tabs are cleared.
async function isBusy(io, uid, online) {
  for (const call of await sql.all('SELECT * FROM calls WHERE caller_id = ? OR callee_id = ?', [uid, uid])) {
    if (callAlive(call, online)) return true;
    await endCall(io, call, call.connected_at ? 'disconnected' : 'no-answer');
  }
  for (const m of await sql.all('SELECT call_id, conn FROM group_call_members WHERE user_id = ?', [uid])) {
    if (tabOnline(online, uid, m.conn)) return true;
    await leaveGroupCallConn(io, m.conn);
  }
  for (const r of await sql.all(`SELECT conn FROM random_queue WHERE user_id = ?
    UNION ALL SELECT a_conn FROM random_matches WHERE a_user_id = ? UNION ALL SELECT b_conn FROM random_matches WHERE b_user_id = ?`, [uid, uid, uid])) {
    if (tabOnline(online, uid, r.conn)) return true;
    await leaveRandom(io, r.conn, uid, online);
  }
  return false;
}

const myCall = (callId, me) => (typeof callId === 'string'
  ? sql.one('SELECT * FROM calls WHERE id = ? AND (caller_id = ? OR callee_id = ?)', [callId, me.id, me.id]) : null);

on('call:invite', async ({ me, io, conn, online }, payload) => {
  const kind = payload?.kind === 'video' ? 'video' : 'audio';
  const toId = Number(payload?.to);
  const callee = Number.isInteger(toId) && toId !== me.id ? await store.getUser(toId) : null;
  if (!callee) return { error: 'User not found.' };
  if (await store.isBlockedEitherWay(me.id, callee.id)) return { error: 'You can’t contact this person.' };
  const map = await online();
  if (!map.has(callee.id)) return { error: `${callee.display_name} is offline right now.` };
  if (await isBusy(io, me.id, map)) return { error: 'You are already in a call.' };
  if (await isBusy(io, callee.id, map)) return { error: `${callee.display_name} is on another call.` };

  const id = newId();
  await sql.run(`INSERT INTO calls (id, kind, caller_id, caller_conn, caller_name, callee_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, kind, me.id, conn, me.display_name, callee.id, now()]);
  io.to(`user:${callee.id}`).emit('call:incoming', { callId: id, kind, from: publicUser(me) });
  return { callId: id };
});

on('call:accept', async ({ me, io, conn, socket }, callId) => {
  const call = await sql.one(`UPDATE calls SET callee_conn = ?, connected_at = ?
    WHERE id = ? AND callee_id = ? AND callee_conn IS NULL RETURNING *`, [conn, now(), String(callId), me.id]);
  if (!call) return { error: 'This call is no longer available.' };
  io.to(call.caller_conn).emit('call:accepted', { callId: call.id });
  socket.to(`user:${me.id}`).emit('call:taken', { callId: call.id }); // stop ringing in your other tabs
  return { ok: true };
});

on('call:decline', async ({ me, io }, callId) => {
  const call = await myCall(callId, me);
  if (call && call.callee_id === me.id && !call.callee_conn) await endCall(io, call, 'declined');
});

on('call:end', async ({ me, io }, callId) => {
  const call = await myCall(callId, me);
  if (call) await endCall(io, call, call.callee_conn ? 'ended' : 'cancelled');
});

// The caller's tab says nobody answered in time.
on('call:timeout', async ({ me, io }, callId) => {
  const call = await myCall(callId, me);
  if (call && !call.connected_at) await endCall(io, call, 'no-answer');
});

// Relay offers/answers and ICE candidates between the two connected tabs only.
on('call:signal', async ({ me, io, conn }, payload) => {
  if (!payload?.data || typeof payload.data !== 'object' || JSON.stringify(payload.data).length > 20000) return;
  const call = await myCall(payload.callId, me);
  if (!call || !call.callee_conn) return;
  const mineIsCaller = conn === call.caller_conn;
  if (!mineIsCaller && conn !== call.callee_conn) return;
  io.to(mineIsCaller ? call.callee_conn : call.caller_conn).emit('call:signal', { callId: call.id, data: payload.data });
});

// ---------- group calls (mesh: everyone connects to everyone, so keep it small) ----------

const groupCallMembers = (callId) => sql.all('SELECT * FROM group_call_members WHERE call_id = ? ORDER BY joined_at', [callId]);

export async function groupCallStatus(gc) {
  const members = await groupCallMembers(gc.id);
  return { groupId: gc.group_id, callId: gc.id, kind: gc.kind, userIds: [...new Set(members.map((m) => m.user_id))] };
}
async function broadcastGroupCall(io, gid) {
  const gc = await sql.one('SELECT * FROM group_calls WHERE group_id = ?', [gid]);
  io.to(`group:${gid}`).emit('gcall:status', gc ? await groupCallStatus(gc) : { groupId: gid, callId: null });
}

async function endGroupCall(io, gc) {
  const gone = await sql.run('DELETE FROM group_calls WHERE id = ?', [gc.id]);
  if (!gone.rowCount) return;
  await broadcastGroupCall(io, gc.group_id);
  if (!(await store.getGroup(gc.group_id))) return;
  const label = gc.kind === 'video' ? 'Group video call' : 'Group audio call';
  const body = gc.ever_connected ? `📹 ${label} ended · ${fmt(now() - gc.started_at)}` : `📹 ${label} ended · no one joined`;
  io.to(`group:${gc.group_id}`).emit('message', await store.addMessage({ groupId: gc.group_id, senderId: gc.starter_id, body, system: true }));
}

async function leaveGroupCallConn(io, conn) {
  for (const row of await sql.all('DELETE FROM group_call_members WHERE conn = ? RETURNING call_id', [conn])) {
    const gc = await sql.one('SELECT * FROM group_calls WHERE id = ?', [row.call_id]);
    if (!gc) continue;
    const rest = await groupCallMembers(gc.id);
    for (const m of rest) io.to(m.conn).emit('gcall:peer-left', { callId: gc.id, socketId: conn });
    if (!rest.length) await endGroupCall(io, gc);
    else await broadcastGroupCall(io, gc.group_id);
  }
}

// Drop tabs that closed without saying goodbye; end the call if nobody is left.
async function pruneGroupCall(io, gc, online) {
  for (const m of await groupCallMembers(gc.id)) if (!tabOnline(online, m.user_id, m.conn)) await leaveGroupCallConn(io, m.conn);
  const left = await sql.one('SELECT * FROM group_calls WHERE id = ?', [gc.id]);
  if (left && !(await groupCallMembers(gc.id)).length && now() - gc.started_at > 60 * 1000) await endGroupCall(io, left);
  return sql.one('SELECT * FROM group_calls WHERE id = ?', [gc.id]);
}

// When someone leaves or is removed from a group, drop them from its call too.
export async function dropUserFromGroupCall(io, gid, uid) {
  const gc = await sql.one('SELECT * FROM group_calls WHERE group_id = ?', [gid]);
  if (!gc) return;
  for (const m of await sql.all('SELECT conn FROM group_call_members WHERE call_id = ? AND user_id = ?', [gc.id, uid])) {
    io.to(m.conn).emit('gcall:kicked', { callId: gc.id });
    await leaveGroupCallConn(io, m.conn);
  }
}

// Calls running in your groups (for the page's first load).
export async function groupCallsFor(io, uid, online) {
  const out = [];
  for (const gc of await sql.all(`SELECT g.* FROM group_calls g JOIN chat_group_members m ON m.group_id = g.group_id WHERE m.user_id = ?`, [uid])) {
    const live = await pruneGroupCall(io, gc, online);
    if (live) out.push(await groupCallStatus(live));
  }
  return out;
}

on('gcall:start', async ({ me, io, allow, online }, payload) => {
  const gid = Number(payload?.groupId);
  const group = await store.getGroup(gid);
  if (!group || !(await store.isGroupMember(gid, me.id))) return { error: 'Group not found.' };
  const map = await online();
  const existing = await sql.one('SELECT * FROM group_calls WHERE group_id = ?', [gid]);
  const live = existing && await pruneGroupCall(io, existing, map);
  if (live) return { callId: live.id, kind: live.kind }; // already running: just join
  if (await isBusy(io, me.id, map)) return { error: 'You are already in a call.' };
  if (!allow()) return { error: 'Slow down a little.' };

  const kind = payload?.kind === 'audio' ? 'audio' : 'video';
  const id = newId();
  const created = await sql.run('INSERT INTO group_calls (id, group_id, kind, starter_id, started_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    [id, gid, kind, me.id, now()]);
  if (!created.rowCount) {
    const other = await sql.one('SELECT * FROM group_calls WHERE group_id = ?', [gid]);
    return other ? { callId: other.id, kind: other.kind } : { error: 'Couldn’t start the call. Try again.' };
  }
  io.to(`group:${gid}`).emit('message', await store.addMessage({ groupId: gid, senderId: me.id, body: `${me.display_name} started a group ${kind} call`, system: true }));
  io.to(`group:${gid}`).except(`user:${me.id}`).emit('gcall:ring', { callId: id, groupId: gid, groupName: group.name, kind, from: publicUser(me) });
  await broadcastGroupCall(io, gid);
  return { callId: id, kind };
});

on('gcall:join', async ({ me, io, conn, socket, online }, callId) => {
  const gc = typeof callId === 'string' && await sql.one('SELECT * FROM group_calls WHERE id = ?', [callId]);
  if (!gc || !(await store.isGroupMember(gc.group_id, me.id))) return { error: 'This call has ended.' };
  const map = await online();
  if (await isBusy(io, me.id, map)) return { error: 'You are already in a call (maybe in another tab).' };
  const live = await pruneGroupCall(io, gc, map);
  if (!live) return { error: 'This call has ended.' };
  const members = await groupCallMembers(gc.id);
  if (members.length >= GROUP_CALL_MAX) return { error: `This call is full (${GROUP_CALL_MAX} people max).` };

  const meUser = publicUser(me);
  await sql.run('INSERT INTO group_call_members (call_id, conn, user_id, user_json, joined_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    [gc.id, conn, me.id, JSON.stringify(meUser), now()]);
  if (members.length) await sql.run('UPDATE group_calls SET ever_connected = 1 WHERE id = ?', [gc.id]);

  // Existing people wait for the newcomer's offer; the newcomer calls each of them.
  const peers = members.map((m) => ({ socketId: m.conn, user: JSON.parse(m.user_json) }));
  for (const p of peers) io.to(p.socketId).emit('gcall:peer-joined', { callId: gc.id, socketId: conn, user: meUser });
  socket.to(`user:${me.id}`).emit('gcall:taken', { callId: gc.id }); // stop ringing in your other tabs
  await broadcastGroupCall(io, gc.group_id);
  return { ok: true, groupId: gc.group_id, kind: gc.kind, startedAt: gc.started_at, peers, socketId: conn };
});

// Relay offers/answers/ICE/mic-camera state between two people in the same call.
on('gcall:signal', async ({ io, conn }, payload) => {
  if (!payload?.data || typeof payload.data !== 'object' || JSON.stringify(payload.data).length > 20000) return;
  if (typeof payload.callId !== 'string' || typeof payload.to !== 'string') return;
  const both = await sql.all('SELECT conn, user_json FROM group_call_members WHERE call_id = ? AND conn IN (?, ?)', [payload.callId, conn, payload.to]);
  const mine = both.find((m) => m.conn === conn);
  if (!mine || !both.some((m) => m.conn === payload.to)) return;
  io.to(payload.to).emit('gcall:signal', { callId: payload.callId, from: conn, fromUser: JSON.parse(mine.user_json), data: payload.data });
});

on('gcall:leave', async ({ io, conn }) => { await leaveGroupCallConn(io, conn); });

// ---------- Anon Call: random 1:1 calls between people in anonymous mode ----------

async function randomCounts() {
  const rows = await sql.all('SELECT kind, COUNT(*) AS n FROM random_queue GROUP BY kind');
  const waiting = { audio: 0, video: 0 };
  for (const r of rows) waiting[r.kind] = r.n;
  const { n } = await sql.one('SELECT COUNT(*) AS n FROM random_matches');
  return { waiting, inCalls: n * 2 };
}
const broadcastRandomCount = async (io) => io.emit('rcall:count', await randomCounts());

// Put someone in the queue, or pair them with the first suitable person already waiting.
// entry: { conn, userId, account, kind, user }
async function enqueueRandom(io, entry, online) {
  await sql.tx(async (t) => {
    await t.run('SELECT pg_advisory_xact_lock(7313)'); // one matchmaker at a time
    const waiting = await t.all(`SELECT q.* FROM random_queue q WHERE q.kind = ? AND q.account_id <> ? AND q.conn <> ?
      AND NOT EXISTS (SELECT 1 FROM random_recent r WHERE r.until > ? AND ((r.conn = q.conn AND r.other_conn = ?) OR (r.conn = ? AND r.other_conn = q.conn)))
      AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = q.user_id AND b.blocked_id = ?) OR (b.blocker_id = ? AND b.blocked_id = q.user_id))
      ORDER BY q.enqueued_at`, [entry.kind, entry.account, entry.conn, now(), entry.conn, entry.conn, entry.userId, entry.userId]);
    let other = null;
    for (const w of waiting) {
      if (tabOnline(online, w.user_id, w.conn)) { other = w; break; }
      await t.run('DELETE FROM random_queue WHERE conn = ?', [w.conn]); // their tab is gone
    }
    if (!other) {
      await t.run(`INSERT INTO random_queue (conn, user_id, account_id, kind, user_json, enqueued_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (conn) DO UPDATE SET kind = excluded.kind, enqueued_at = excluded.enqueued_at`,
      [entry.conn, entry.userId, entry.account, entry.kind, JSON.stringify(entry.user), now()]);
      io.to(entry.conn).emit('rcall:waiting', { kind: entry.kind });
      return;
    }
    await t.run('DELETE FROM random_queue WHERE conn IN (?, ?)', [other.conn, entry.conn]);
    const id = newId();
    const otherUser = JSON.parse(other.user_json);
    await t.run(`INSERT INTO random_matches (id, kind, a_conn, a_user_id, a_account, a_user, b_conn, b_user_id, b_account, b_user, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, entry.kind, other.conn, other.user_id, other.account_id, other.user_json, entry.conn, entry.userId, entry.account, JSON.stringify(entry.user), now()]);
    // the one who waited longest makes the WebRTC offer
    io.to(other.conn).emit('rcall:matched', { matchId: id, kind: entry.kind, peer: entry.user, role: 'caller' });
    io.to(entry.conn).emit('rcall:matched', { matchId: id, kind: entry.kind, peer: otherUser, role: 'callee' });
  });
  await broadcastRandomCount(io);
}

const matchOf = (conn) => sql.one('SELECT * FROM random_matches WHERE a_conn = ? OR b_conn = ?', [conn, conn]);
const sideOf = (m, conn) => (m.a_conn === conn
  ? { conn: m.a_conn, userId: m.a_user_id, account: m.a_account, kind: m.kind, user: JSON.parse(m.a_user) }
  : { conn: m.b_conn, userId: m.b_user_id, account: m.b_account, kind: m.kind, user: JSON.parse(m.b_user) });

// End the match `conn` is in. The other person is told and goes back in the queue.
async function endRandomMatch(io, conn, reason, online) {
  const m = await sql.one('DELETE FROM random_matches WHERE a_conn = ? OR b_conn = ? RETURNING *', [conn, conn]);
  if (!m) return;
  const other = sideOf(m, m.a_conn === conn ? m.b_conn : m.a_conn);
  const until = now() + RANDOM_REMATCH_MS;
  for (const [a, b] of [[conn, other.conn], [other.conn, conn]]) {
    await sql.run(`INSERT INTO random_recent (conn, other_conn, until) VALUES (?, ?, ?)
      ON CONFLICT (conn) DO UPDATE SET other_conn = excluded.other_conn, until = excluded.until`, [a, b, until]);
  }
  io.to(other.conn).emit('rcall:ended', { matchId: m.id, reason });
  if (online && tabOnline(online, other.userId, other.conn)) await enqueueRandom(io, other, online);
}

async function leaveRandom(io, conn, _uid, online = null) {
  await sql.run('DELETE FROM random_queue WHERE conn = ?', [conn]);
  await endRandomMatch(io, conn, 'left', online);
  await sql.run('DELETE FROM random_recent WHERE conn = ?', [conn]);
  await broadcastRandomCount(io);
}

on('rcall:join', async ({ me, io, conn, allow, online }, payload) => {
  if (!me.owner_id) return { error: 'Turn on anonymous mode to use Anon Call.', needsAnon: true };
  const kind = payload?.kind === 'video' ? 'video' : 'audio';
  const map = await online();
  const elsewhere = await sql.one(`SELECT conn FROM random_queue WHERE user_id = ? AND conn <> ?
    UNION ALL SELECT a_conn FROM random_matches WHERE a_user_id = ? AND a_conn <> ?
    UNION ALL SELECT b_conn FROM random_matches WHERE b_user_id = ? AND b_conn <> ?`, [me.id, conn, me.id, conn, me.id, conn]);
  if (elsewhere && tabOnline(map, me.id, elsewhere.conn)) return { error: 'You’re already using Anon Call in another tab.' };
  const mineHere = await sql.one('SELECT 1 FROM random_queue WHERE conn = ? UNION ALL SELECT 1 FROM random_matches WHERE a_conn = ? OR b_conn = ?', [conn, conn, conn]);
  if (!mineHere && await isBusy(io, me.id, map)) return { error: 'You are already in a call.' };
  if (!allow()) return { error: 'Slow down a little.' };
  await sql.run('DELETE FROM random_queue WHERE conn = ?', [conn]);
  await endRandomMatch(io, conn, 'skipped', map);
  await enqueueRandom(io, { conn, userId: me.id, account: me.owner_id, kind, user: publicUser(me) }, map);
  return { ok: true };
});

// Skip this person and look for someone else.
on('rcall:next', async ({ io, conn, allow, online }) => {
  const m = await matchOf(conn);
  if (!m) return { error: 'You’re not in a call.' };
  if (!allow()) return { error: 'Slow down a little.' };
  const mine = sideOf(m, conn);
  const map = await online();
  await endRandomMatch(io, conn, 'skipped', map);
  await enqueueRandom(io, mine, map);
  return { ok: true };
});

on('rcall:leave', async ({ me, io, conn, online }) => { await leaveRandom(io, conn, me.id, await online()); });

on('rcall:count', () => randomCounts());

// Relay offers/answers/ICE between the two people in the same match only.
on('rcall:signal', async ({ io, conn }, payload) => {
  if (!payload?.data || typeof payload.data !== 'object' || JSON.stringify(payload.data).length > 20000) return;
  const m = await matchOf(conn);
  if (!m || m.id !== payload.matchId) return;
  io.to(m.a_conn === conn ? m.b_conn : m.a_conn).emit('rcall:signal', { matchId: m.id, data: payload.data });
});

// ---------- a tab is closing ----------

export async function tabClosed(io, conn, userId, online) {
  await leaveRandom(io, conn, userId, online);
  await leaveGroupCallConn(io, conn);
  for (const call of await sql.all('SELECT * FROM calls WHERE caller_conn = ? OR callee_conn = ?', [conn, conn])) {
    await endCall(io, call, 'disconnected');
  }
  await store.setLastSeen(userId);
}

on('bye', async ({ me, io, conn, online }) => {
  const map = await online();
  map.get(me.id)?.delete(conn); // this tab is leaving
  await tabClosed(io, conn, me.id, map);
});
