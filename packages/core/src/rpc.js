// Every action a browser tab can ask for (what used to be `socket.on(...)` handlers).
// A handler gets the request context and the payload, and returns the reply for the browser.
//
//   on('message', async (c, payload) => { ...; return { ok: true }; })
//
// c = { me, conn, io, socket, allow(), online() }
import * as store from './store.js';
import { MEDIA_NAME_RE, extOf } from './config.js';
import { publicUser } from './auth.js';
import { realtime } from './realtime.js';

export const handlers = new Map();
export const on = (event, fn) => handlers.set(event, fn);

// ---------- shared helpers ----------

// Checks that `name` is an unused upload of the right kind owned by `userId`.
export async function ownedUpload(name, userId, exts) {
  if (typeof name !== 'string' || !MEDIA_NAME_RE.test(name) || !exts.has(extOf(name))) return false;
  const upload = await store.getUpload(name);
  return !!upload && upload.user_id === userId && !(await store.isUploadUsed(name));
}

// Resolve a conversation reference sent by the browser: { type: 'room' | 'group' | 'dm', id }
export async function resolveConv(conv, me) {
  if (!conv || typeof conv !== 'object') return null;
  const id = Number(conv.id);
  if (!Number.isInteger(id)) return null;
  if (conv.type === 'room') return (await store.getRoom(id)) ? { type: 'room', id } : null;
  if (conv.type === 'group') return (await store.isGroupMember(id, me.id)) ? { type: 'group', id } : null;
  if (conv.type === 'dm' && id !== me.id) return (await store.getUser(id)) ? { type: 'dm', id } : null;
  return null;
}

export async function canSeeMessage(row, uid) {
  if (row.room_id != null) return true;
  if (row.group_id != null) return store.isGroupMember(row.group_id, uid);
  return row.sender_id === uid || row.recipient_id === uid;
}
// Everyone who can see a message (to send edits, deletes and reactions).
export function messageAudience(io, row) {
  if (row.room_id != null) return io;
  if (row.group_id != null) return io.to(`group:${row.group_id}`);
  return io.to(`user:${row.sender_id}`).to(`user:${row.recipient_id}`);
}
// True if a message row belongs to conversation `c` (as resolved for user `uid`).
export function rowInConv(row, c, uid) {
  if (c.type === 'room') return row.room_id === c.id;
  if (c.type === 'group') return row.group_id === c.id;
  return row.room_id == null && row.group_id == null
    && ((row.sender_id === uid && row.recipient_id === c.id) || (row.sender_id === c.id && row.recipient_id === uid));
}
// Read receipts are kept for DMs and groups only.
export const readKey = (c, uid) => (c.type === 'dm' ? `dm:${Math.min(c.id, uid)}-${Math.max(c.id, uid)}`
  : c.type === 'group' ? `group:${c.id}` : null);

// Everyone in the People list, with who's online right now.
export async function peopleList(online) {
  const map = online ?? await realtime.online();
  return (await store.listPeople()).map((u) => ({
    ...publicUser(u),
    online: map.has(u.id),
    lastSeen: map.has(u.id) ? null : u.last_seen ?? null,
  }));
}
