// Reading and writing chat data: users, sessions, rooms, messages, groups, friends, stories,
// blocks, reports and uploads. Every function is async (Postgres).
import crypto from 'node:crypto';
import { sql } from './db.js';

export const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const now = () => Date.now();
const placeholders = (n) => Array.from({ length: n }, () => '?').join(',');

// ---------- users ----------

export async function createUser({ username, displayName, passwordHash = null, isAnon = false, ownerId = null }, t = sql) {
  return t.one(
    `INSERT INTO users (username, display_name, password_hash, is_anon, owner_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
    [username, displayName, passwordHash, isAnon ? 1 : 0, ownerId, now()]
  );
}
export const getUser = (id) => (Number.isInteger(Number(id)) ? sql.one('SELECT * FROM users WHERE id = ?', [Number(id)]) : null);
export const findUserByUsername = (username) => sql.one('SELECT * FROM users WHERE lower(username) = lower(?)', [username]);
export const setLastSeen = (userId) => sql.run('UPDATE users SET last_seen = ? WHERE id = ?', [now(), userId]);
export const setAvatar = (userId, name) => sql.run('UPDATE users SET avatar = ? WHERE id = ?', [name, userId]);
export const isAvatar = async (name) => !!(await sql.one('SELECT 1 FROM users WHERE avatar = ? LIMIT 1', [name]));

// Registered people, plus anonymous identities that were around in the last 12 hours.
export const listPeople = () => sql.all(`
  SELECT * FROM users WHERE is_anon = 0
  UNION ALL
  SELECT u.* FROM users u WHERE u.is_anon = 1
    AND EXISTS (SELECT 1 FROM connections c WHERE c.user_id = u.id AND c.created_at > ?)
  ORDER BY display_name`, [now() - 12 * 3600 * 1000]);

// ---------- sessions & connections ----------

export const createSession = (token, userId, ttlMs) =>
  sql.run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', [hashToken(token), userId, now() + ttlMs]);
export const getSessionUser = (token) => sql.one(
  'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?',
  [hashToken(token), now()]
);
export const deleteSession = (token) => sql.run('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
export const extendSession = (token, ttlMs) => sql.run('UPDATE sessions SET expires_at = ? WHERE token_hash = ?', [now() + ttlMs, hashToken(token)]);
export const setSessionUser = (token, userId) => sql.run('UPDATE sessions SET user_id = ? WHERE token_hash = ?', [userId, hashToken(token)]);

// A browser tab. Its id is random and only ever told to that tab.
export async function addConnection(userId, token) {
  const conn = crypto.randomUUID();
  await sql.run('INSERT INTO connections (conn, user_id, session_hash, created_at) VALUES (?, ?, ?, ?)', [conn, userId, hashToken(token), now()]);
  return conn;
}
export const getConnection = (conn) => (typeof conn === 'string' && conn.length <= 64
  ? sql.one('SELECT * FROM connections WHERE conn = ?', [conn]) : null);
export const connectionUsers = async (conns) => {
  if (!conns.length) return new Map();
  const rows = await sql.all(`SELECT conn, user_id FROM connections WHERE conn IN (${placeholders(conns.length)})`, conns);
  return new Map(rows.map((r) => [r.conn, r.user_id]));
};

export async function makeMember(id, { username, displayName, passwordHash }) {
  return sql.one(
    'UPDATE users SET username = ?, display_name = ?, password_hash = ?, is_anon = 0 WHERE id = ? AND is_anon = 1 AND owner_id IS NULL RETURNING *',
    [username, displayName, passwordHash, id]
  );
}

// ---------- rooms ----------

export const listRooms = () => sql.all('SELECT id, name FROM rooms ORDER BY id');
export const getRoom = (id) => sql.one('SELECT id, name FROM rooms WHERE id = ?', [id]);
export const createRoom = (name, userId) =>
  sql.one('INSERT INTO rooms (name, created_by, created_at) VALUES (?, ?, ?) RETURNING id, name', [name, userId, now()]);

// ---------- messages ----------

const MSG_SELECT = 'SELECT m.*, u.display_name, u.is_anon, u.avatar FROM messages m JOIN users u ON u.id = m.sender_id';

const toMessage = (r) => ({
  id: r.id,
  roomId: r.room_id,
  groupId: r.group_id ?? null,
  system: !!r.system,
  senderId: r.sender_id,
  recipientId: r.recipient_id,
  body: r.body,
  image: r.image ?? null,
  audio: r.audio ?? null,
  audioMs: r.audio_ms ?? null,
  editedAt: r.edited_at ?? null,
  deleted: !!r.deleted,
  createdAt: r.created_at,
  sender: { id: r.sender_id, displayName: r.display_name, isAnon: !!r.is_anon, avatar: r.avatar ?? null },
  replyToId: r.reply_to ?? null,
  replyTo: null,
  reactions: [],
});

const REPLY_SNIPPET = 140;
const toReplyPreview = (r) => ({
  id: r.id,
  senderId: r.sender_id,
  senderName: r.display_name,
  body: r.deleted ? '' : r.body.slice(0, REPLY_SNIPPET),
  image: !r.deleted && !!r.image,
  audio: !r.deleted && !!r.audio,
  deleted: !!r.deleted,
});

// Fill in reactions and reply previews for a list of messages, one query each.
async function hydrate(messages) {
  if (!messages.length) return messages;
  const byId = new Map(messages.map((m) => [m.id, m]));
  const ids = [...byId.keys()];
  const rows = await sql.all(
    `SELECT message_id, user_id, emoji FROM reactions WHERE message_id IN (${placeholders(ids.length)}) ORDER BY created_at`, ids
  );
  for (const r of rows) byId.get(r.message_id).reactions.push({ userId: r.user_id, emoji: r.emoji });

  const quotedIds = [...new Set(messages.map((m) => m.replyToId).filter((id) => id != null))];
  if (quotedIds.length) {
    const quoted = new Map((await sql.all(
      `SELECT m.id, m.sender_id, m.body, m.image, m.audio, m.deleted, u.display_name FROM messages m
       JOIN users u ON u.id = m.sender_id WHERE m.id IN (${placeholders(quotedIds.length)})`, quotedIds
    )).map((r) => [r.id, toReplyPreview(r)]));
    for (const m of messages) {
      if (m.replyToId == null) continue;
      m.replyTo = quoted.get(m.replyToId)
        ?? { id: m.replyToId, senderId: null, senderName: '', body: '', image: false, audio: false, deleted: true };
    }
  }
  return messages;
}

export async function addMessage({
  roomId = null, groupId = null, senderId, recipientId = null, body, image = null, audio = null, audioMs = null, system = false, replyTo = null,
}) {
  const { id } = await sql.one(
    `INSERT INTO messages (room_id, group_id, sender_id, recipient_id, body, image, audio, audio_ms, system, reply_to, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [roomId, groupId, senderId, recipientId, body, image, audio, audioMs, system ? 1 : 0, replyTo, now()]
  );
  return getMessage(id);
}
export const getMessageRow = (id) => (Number.isInteger(id) ? sql.one('SELECT * FROM messages WHERE id = ?', [id]) : null);
export async function getMessage(id) {
  const row = await sql.one(`${MSG_SELECT} WHERE m.id = ?`, [id]);
  return row ? (await hydrate([toMessage(row)]))[0] : null;
}
export const editMessage = (id, body) => sql.run('UPDATE messages SET body = ?, edited_at = ? WHERE id = ? AND deleted = 0', [body, now(), id]);
export async function deleteMessage(id) {
  await sql.run("UPDATE messages SET deleted = 1, body = '', image = NULL, audio = NULL, audio_ms = NULL WHERE id = ?", [id]);
  await sql.run('DELETE FROM reactions WHERE message_id = ?', [id]);
}

// history: newest page first; `before` = messages older than this id
const NO_CURSOR = 2147483647;
async function page(rows, limit) {
  const hasMore = rows.length > limit;
  return { messages: await hydrate(rows.slice(0, limit).reverse().map(toMessage)), hasMore };
}
export const groupHistory = async (gid, { before = NO_CURSOR, limit = 50 } = {}) =>
  page(await sql.all(`${MSG_SELECT} WHERE m.group_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`, [gid, before, limit + 1]), limit);
export const roomHistory = async (roomId, { before = NO_CURSOR, limit = 50 } = {}) =>
  page(await sql.all(`${MSG_SELECT} WHERE m.room_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`, [roomId, before, limit + 1]), limit);
export const dmHistory = async (a, b, { before = NO_CURSOR, limit = 50 } = {}) =>
  page(await sql.all(`${MSG_SELECT} WHERE m.room_id IS NULL AND m.group_id IS NULL
    AND ((m.sender_id = ? AND m.recipient_id = ?) OR (m.sender_id = ? AND m.recipient_id = ?))
    AND m.id < ? ORDER BY m.id DESC LIMIT ?`, [a, b, b, a, before, limit + 1]), limit);

export async function setReaction(messageId, userId, emoji) {
  if (emoji) {
    await sql.run(`INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (message_id, user_id) DO UPDATE SET emoji = excluded.emoji, created_at = excluded.created_at`,
    [messageId, userId, emoji, now()]);
  } else {
    await sql.run('DELETE FROM reactions WHERE message_id = ? AND user_id = ?', [messageId, userId]);
  }
  return (await sql.all('SELECT user_id, emoji FROM reactions WHERE message_id = ? ORDER BY created_at', [messageId]))
    .map((r) => ({ userId: r.user_id, emoji: r.emoji }));
}

export const setRead = (userId, convKey, messageId) => sql.run(
  `INSERT INTO conv_reads (user_id, conv_key, last_read_id, updated_at) VALUES (?, ?, ?, ?)
   ON CONFLICT (user_id, conv_key) DO UPDATE
     SET last_read_id = GREATEST(conv_reads.last_read_id, excluded.last_read_id), updated_at = excluded.updated_at`,
  [userId, convKey, messageId, now()]
);
export const readsFor = async (convKey) =>
  (await sql.all('SELECT user_id, last_read_id FROM conv_reads WHERE conv_key = ?', [convKey])).map((r) => ({ userId: r.user_id, messageId: r.last_read_id }));

// ---------- group chats ----------

export function createGroup(name, ownerId, memberIds) {
  return sql.tx(async (t) => {
    const { id } = await t.one('INSERT INTO chat_groups (name, owner_id, created_at) VALUES (?, ?, ?) RETURNING id', [name, ownerId, now()]);
    for (const uid of [ownerId, ...memberIds]) {
      await t.run('INSERT INTO chat_group_members (group_id, user_id, joined_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [id, uid, now()]);
    }
    return id;
  });
}
export const getGroup = (id) => (Number.isInteger(id) ? sql.one('SELECT * FROM chat_groups WHERE id = ?', [id]) : null);
export const isGroupMember = async (gid, uid) =>
  Number.isInteger(gid) && !!(await sql.one('SELECT 1 FROM chat_group_members WHERE group_id = ? AND user_id = ?', [gid, uid]));
export const addGroupMember = async (gid, uid) =>
  (await sql.run('INSERT INTO chat_group_members (group_id, user_id, joined_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [gid, uid, now()])).rowCount > 0;
export const removeGroupMember = async (gid, uid) =>
  (await sql.run('DELETE FROM chat_group_members WHERE group_id = ? AND user_id = ?', [gid, uid])).rowCount > 0;
export const renameGroup = (gid, name) => sql.run('UPDATE chat_groups SET name = ? WHERE id = ?', [name, gid]);
export const setGroupOwner = (gid, uid) => sql.run('UPDATE chat_groups SET owner_id = ? WHERE id = ?', [uid, gid]);
const groupMembers = (gid) => sql.all(`SELECT u.id, u.display_name, u.is_anon, u.avatar FROM chat_group_members gm
  JOIN users u ON u.id = gm.user_id WHERE gm.group_id = ? ORDER BY gm.joined_at, u.id`, [gid]);
export const groupMemberIds = async (gid) => (await groupMembers(gid)).map((r) => r.id);
export const groupIdsFor = async (uid) =>
  (await sql.all('SELECT group_id FROM chat_group_members WHERE user_id = ? ORDER BY group_id', [uid])).map((r) => r.group_id);
export async function deleteGroup(gid) {
  await sql.run('DELETE FROM messages WHERE group_id = ?', [gid]);
  await sql.run('DELETE FROM chat_groups WHERE id = ?', [gid]);
}
export async function groupPayload(gid) {
  const g = await getGroup(gid);
  if (!g) return null;
  return {
    id: g.id, name: g.name, ownerId: g.owner_id,
    members: (await groupMembers(gid)).map((r) => ({ id: r.id, displayName: r.display_name, isAnon: !!r.is_anon, avatar: r.avatar ?? null })),
  };
}
export const groupsFor = async (uid) => (await Promise.all((await groupIdsFor(uid)).map(groupPayload))).filter(Boolean);

// ---------- blocking & reports ----------

export const blockUser = (blocker, blocked) =>
  sql.run('INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [blocker, blocked, now()]);
export const unblockUser = (blocker, blocked) => sql.run('DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?', [blocker, blocked]);
export const blockedIds = async (blocker) =>
  (await sql.all('SELECT blocked_id FROM blocks WHERE blocker_id = ? ORDER BY created_at', [blocker])).map((r) => r.blocked_id);
export const isBlockedEitherWay = async (a, b) => !!(await sql.one(
  'SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?) LIMIT 1', [a, b, b, a]
));
export async function addReport({ reporterId, reportedId, reportedName, messageId = null, messageBody = null, reason, details = null }) {
  const { id } = await sql.one(`INSERT INTO reports (reporter_id, reported_id, reported_name, message_id, message_body, reason, details, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`, [reporterId, reportedId, reportedName, messageId, messageBody, reason, details, now()]);
  return id;
}
export const countRecentReports = async (reporterId, sinceMs) =>
  (await sql.one('SELECT COUNT(*) AS n FROM reports WHERE reporter_id = ? AND created_at > ?', [reporterId, now() - sinceMs])).n;

// ---------- friends ----------

export const getFriendship = (a, b) => sql.one(
  'SELECT * FROM friendships WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)', [a, b, b, a]
);
export async function friendsFor(userId) {
  return (await sql.all('SELECT * FROM friendships WHERE requester_id = ? OR addressee_id = ?', [userId, userId])).map((r) => {
    const mine = r.requester_id === userId;
    return { userId: mine ? r.addressee_id : r.requester_id, status: r.status === 'accepted' ? 'friends' : mine ? 'outgoing' : 'incoming' };
  });
}
export const addFriendRequest = (from, to) =>
  sql.run("INSERT INTO friendships (requester_id, addressee_id, status, created_at) VALUES (?, ?, 'pending', ?) ON CONFLICT DO NOTHING", [from, to, now()]);
export const acceptFriendRequest = (from, to) =>
  sql.run("UPDATE friendships SET status = 'accepted' WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'", [from, to]);
export const deleteFriendship = (requester, addressee, status) =>
  sql.run('DELETE FROM friendships WHERE requester_id = ? AND addressee_id = ? AND status = ?', [requester, addressee, status]);

// ---------- stories ----------

const toStory = (r) => ({
  id: r.id, userId: r.user_id,
  user: { id: r.user_id, displayName: r.display_name, isAnon: !!r.is_anon, avatar: r.user_avatar ?? null },
  kind: r.kind, text: r.text, bg: r.bg, image: r.image, createdAt: r.created_at, expiresAt: r.expires_at,
});
export const addStory = ({ userId, kind, text = null, bg = null, image = null, ttlMs }) =>
  sql.run('INSERT INTO stories (user_id, kind, text, bg, image, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [userId, kind, text, bg, image, now(), now() + ttlMs]);
export const getStory = (id) => (Number.isInteger(id) ? sql.one('SELECT * FROM stories WHERE id = ? AND expires_at > ?', [id, now()]) : null);
export const activeStories = async () => (await sql.all(`
  SELECT st.*, u.display_name, u.is_anon, u.avatar AS user_avatar FROM stories st
  JOIN users u ON u.id = st.user_id WHERE st.expires_at > ? ORDER BY st.id`, [now()])).map(toStory);
export const countUserStories = async (userId) =>
  (await sql.one('SELECT COUNT(*) AS n FROM stories WHERE user_id = ? AND expires_at > ?', [userId, now()])).n;
export const deleteStory = async (id, userId) => (await sql.run('DELETE FROM stories WHERE id = ? AND user_id = ?', [id, userId])).rowCount > 0;
export const addStoryView = (storyId, userId) =>
  sql.run('INSERT INTO story_views (story_id, user_id, viewed_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [storyId, userId, now()]);
export const storyViewers = async (storyId) => (await sql.all(`SELECT u.id, u.display_name, u.is_anon, v.viewed_at FROM story_views v
  JOIN users u ON u.id = v.user_id WHERE v.story_id = ? ORDER BY v.viewed_at DESC`, [storyId]))
  .map((r) => ({ id: r.id, displayName: r.display_name, isAnon: !!r.is_anon, viewedAt: r.viewed_at }));

// ---------- uploads ----------

export const addUpload = (name, userId, url) => sql.run('INSERT INTO uploads (name, user_id, url, created_at) VALUES (?, ?, ?, ?)', [name, userId, url ?? null, now()]);
export const getUpload = (name) => sql.one('SELECT * FROM uploads WHERE name = ?', [name]);
export const messageByMedia = (name) => sql.one('SELECT * FROM messages WHERE image = ? OR audio = ? LIMIT 1', [name, name]);
export const storyByImage = (name) => sql.one('SELECT * FROM stories WHERE image = ? LIMIT 1', [name]);
export const isAttachment = async (name) => !!(await sql.one('SELECT 1 FROM attachments WHERE name = ?', [name]));
// True if an uploaded file is already used by a message, story, profile picture or post.
export const isUploadUsed = async (name) => !!(await sql.one(`SELECT 1 WHERE
  EXISTS (SELECT 1 FROM messages WHERE image = ? OR audio = ?)
  OR EXISTS (SELECT 1 FROM stories WHERE image = ?)
  OR EXISTS (SELECT 1 FROM users WHERE avatar = ?)
  OR EXISTS (SELECT 1 FROM attachments WHERE name = ?)`, [name, name, name, name, name]));
// Files uploaded but never used (or whose story expired), older than maxAgeMs.
export const orphanUploads = (maxAgeMs) => sql.all(`SELECT name, url FROM uploads u WHERE created_at < ?
  AND NOT EXISTS (SELECT 1 FROM messages WHERE image = u.name OR audio = u.name)
  AND NOT EXISTS (SELECT 1 FROM stories WHERE image = u.name)
  AND NOT EXISTS (SELECT 1 FROM users WHERE avatar = u.name)
  AND NOT EXISTS (SELECT 1 FROM attachments WHERE name = u.name)`, [now() - maxAgeMs]);
export const deleteUploadRow = (name) => sql.run('DELETE FROM uploads WHERE name = ?', [name]);

// ---------- daily cleanup ----------

export async function purgeExpired() {
  const t = now();
  await sql.run('DELETE FROM sessions WHERE expires_at <= ?', [t]);
  await sql.run('DELETE FROM stories WHERE expires_at <= ?', [t]);
  await sql.run('DELETE FROM connections WHERE created_at < ?', [t - 2 * 24 * 3600 * 1000]);
  await sql.run('DELETE FROM calls WHERE created_at < ?', [t - 12 * 3600 * 1000]);
  await sql.run('DELETE FROM random_recent WHERE until < ?', [t]);
}
