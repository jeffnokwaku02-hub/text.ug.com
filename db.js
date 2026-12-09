// SQLite storage using Node's built-in driver (no native build step needed).
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, 'textug.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name  TEXT NOT NULL,
    password_hash TEXT,
    is_anon       INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rooms (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id      INTEGER REFERENCES rooms(id) ON DELETE CASCADE,
    sender_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    body         TEXT NOT NULL,
    created_at   INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id);
  CREATE INDEX IF NOT EXISTS idx_messages_dm ON messages(sender_id, recipient_id, id);
`);

// Columns added after the first release, so migrate older databases.
const userCols = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
for (const [col, type] of [['last_seen', 'INTEGER'], ['avatar', 'TEXT']]) {
  if (!userCols.has(col)) db.exec(`ALTER TABLE users ADD COLUMN ${col} ${type}`);
}
const messageCols = new Set(db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name));
for (const [col, type] of [
  ['image', 'TEXT'], ['audio', 'TEXT'], ['audio_ms', 'INTEGER'],
  ['group_id', 'INTEGER'], ['system', 'INTEGER NOT NULL DEFAULT 0'],
  ['edited_at', 'INTEGER'], ['deleted', 'INTEGER NOT NULL DEFAULT 0'],
  ['reply_to', 'INTEGER'],
]) {
  if (!messageCols.has(col)) db.exec(`ALTER TABLE messages ADD COLUMN ${col} ${type}`);
}
db.exec(`
  CREATE TABLE IF NOT EXISTS uploads (
    name       TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_image ON messages(image);
  CREATE INDEX IF NOT EXISTS idx_messages_audio ON messages(audio);

  CREATE TABLE IF NOT EXISTS stories (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,          -- 'text' | 'image'
    text       TEXT,
    bg         TEXT,
    image      TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_stories_expires ON stories(expires_at);
  CREATE INDEX IF NOT EXISTS idx_stories_image ON stories(image);

  CREATE INDEX IF NOT EXISTS idx_messages_group ON messages(group_id, id);

  CREATE TABLE IF NOT EXISTS chat_groups (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    owner_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_group_members (
    group_id  INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_group_members_user ON chat_group_members(user_id);

  CREATE TABLE IF NOT EXISTS friendships (
    requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    addressee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status       TEXT NOT NULL,        -- 'pending' | 'accepted'
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (requester_id, addressee_id)
  );
  CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON friendships(addressee_id);

  CREATE TABLE IF NOT EXISTS reactions (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    emoji      TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (message_id, user_id)   -- one reaction per person per message
  );
  CREATE INDEX IF NOT EXISTS idx_users_avatar ON users(avatar);

  -- read receipts: the newest message each person has seen in a DM or group
  CREATE TABLE IF NOT EXISTS conv_reads (
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conv_key     TEXT NOT NULL,          -- 'dm:<lowId>-<highId>' or 'group:<id>'
    last_read_id INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    PRIMARY KEY (user_id, conv_key)
  );
  CREATE INDEX IF NOT EXISTS idx_conv_reads_key ON conv_reads(conv_key);

  -- photos attached to public things (feed posts, marketplace listings, events): visible to everyone signed in
  CREATE TABLE IF NOT EXISTS attachments (
    name       TEXT PRIMARY KEY,
    owner_type TEXT NOT NULL,          -- 'post' | 'listing' | 'event'
    owner_id   INTEGER NOT NULL,
    position   INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_attachments_owner ON attachments(owner_type, owner_id, position);

  CREATE TABLE IF NOT EXISTS story_views (
    story_id  INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    viewed_at INTEGER NOT NULL,
    PRIMARY KEY (story_id, user_id)
  );

  -- people a user has blocked: no DMs, calls or friend requests between them,
  -- and the blocker no longer sees the blocked person's messages in rooms and groups
  CREATE TABLE IF NOT EXISTS blocks (
    blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (blocker_id, blocked_id)
  );
  CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks(blocked_id);

  -- reports about users (optionally about one message), for whoever runs the server to review
  CREATE TABLE IF NOT EXISTS reports (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reported_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reported_name TEXT NOT NULL,
    message_id  INTEGER,
    message_body TEXT,
    reason      TEXT NOT NULL,
    details     TEXT,
    created_at  INTEGER NOT NULL
  );
`);
export const uploadsDir = path.join(dataDir, 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

// Default rooms
const seed = db.prepare('INSERT OR IGNORE INTO rooms (name, created_at) VALUES (?, ?)');
for (const name of ['general', 'random', 'help']) seed.run(name, Date.now());

const s = {
  createUser: db.prepare(
    'INSERT INTO users (username, display_name, password_hash, is_anon, created_at) VALUES (?, ?, ?, ?, ?)'
  ),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  userByUsername: db.prepare('SELECT * FROM users WHERE username = ?'),
  setLastSeen: db.prepare('UPDATE users SET last_seen = ? WHERE id = ?'),
  setAvatar: db.prepare('UPDATE users SET avatar = ? WHERE id = ?'),
  userByAvatar: db.prepare('SELECT id FROM users WHERE avatar = ? LIMIT 1'),

  getMessageRow: db.prepare('SELECT * FROM messages WHERE id = ?'),
  upsertReaction: db.prepare(`
    INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (message_id, user_id) DO UPDATE SET emoji = excluded.emoji, created_at = excluded.created_at`),
  deleteReaction: db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ?'),
  reactionsFor: db.prepare('SELECT user_id, emoji FROM reactions WHERE message_id = ? ORDER BY created_at'),
  editMessage: db.prepare('UPDATE messages SET body = ?, edited_at = ? WHERE id = ? AND deleted = 0'),
  deleteMessage: db.prepare(
    "UPDATE messages SET deleted = 1, body = '', image = NULL, audio = NULL, audio_ms = NULL WHERE id = ?"
  ),
  deleteReactionsFor: db.prepare('DELETE FROM reactions WHERE message_id = ?'),
  setRead: db.prepare(`
    INSERT INTO conv_reads (user_id, conv_key, last_read_id, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id, conv_key) DO UPDATE
      SET last_read_id = MAX(last_read_id, excluded.last_read_id), updated_at = excluded.updated_at`),
  readsFor: db.prepare('SELECT user_id, last_read_id FROM conv_reads WHERE conv_key = ?'),
  registeredUsers: db.prepare(
    'SELECT * FROM users WHERE is_anon = 0 ORDER BY display_name COLLATE NOCASE'
  ),

  createSession: db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
  sessionUser: db.prepare(
    'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?'
  ),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  extendSession: db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?'),
  makeMember: db.prepare(
    'UPDATE users SET username = ?, display_name = ?, password_hash = ?, is_anon = 0 WHERE id = ? AND is_anon = 1'
  ),
  purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),

  listRooms: db.prepare('SELECT id, name FROM rooms ORDER BY id'),
  roomById: db.prepare('SELECT id, name FROM rooms WHERE id = ?'),
  createRoom: db.prepare('INSERT INTO rooms (name, created_by, created_at) VALUES (?, ?, ?)'),

  addMessage: db.prepare(`
    INSERT INTO messages (room_id, group_id, sender_id, recipient_id, body, image, audio, audio_ms, system, reply_to, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  groupHistory: db.prepare(`
    SELECT m.*, u.display_name, u.is_anon, u.avatar FROM messages m
    JOIN users u ON u.id = m.sender_id
    WHERE m.group_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`),

  addBlock: db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)'),
  removeBlock: db.prepare('DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?'),
  blockedBy: db.prepare('SELECT blocked_id FROM blocks WHERE blocker_id = ? ORDER BY created_at'),
  blockBetween: db.prepare(
    'SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?) LIMIT 1'
  ),
  addReport: db.prepare(`
    INSERT INTO reports (reporter_id, reported_id, reported_name, message_id, message_body, reason, details, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  countRecentReports: db.prepare('SELECT COUNT(*) AS n FROM reports WHERE reporter_id = ? AND created_at > ?'),

  createGroup: db.prepare('INSERT INTO chat_groups (name, owner_id, created_at) VALUES (?, ?, ?)'),
  groupById: db.prepare('SELECT * FROM chat_groups WHERE id = ?'),
  addGroupMember: db.prepare('INSERT OR IGNORE INTO chat_group_members (group_id, user_id, joined_at) VALUES (?, ?, ?)'),
  removeGroupMember: db.prepare('DELETE FROM chat_group_members WHERE group_id = ? AND user_id = ?'),
  isGroupMember: db.prepare('SELECT 1 FROM chat_group_members WHERE group_id = ? AND user_id = ?'),
  groupMembers: db.prepare(`
    SELECT u.id, u.display_name, u.is_anon, u.avatar FROM chat_group_members gm
    JOIN users u ON u.id = gm.user_id WHERE gm.group_id = ? ORDER BY gm.joined_at, u.id`),
  groupIdsFor: db.prepare('SELECT group_id FROM chat_group_members WHERE user_id = ? ORDER BY group_id'),
  renameGroup: db.prepare('UPDATE chat_groups SET name = ? WHERE id = ?'),
  setGroupOwner: db.prepare('UPDATE chat_groups SET owner_id = ? WHERE id = ?'),
  deleteGroupMessages: db.prepare('DELETE FROM messages WHERE group_id = ?'),
  deleteGroup: db.prepare('DELETE FROM chat_groups WHERE id = ?'),
  addUpload: db.prepare('INSERT INTO uploads (name, user_id, created_at) VALUES (?, ?, ?)'),
  getUpload: db.prepare('SELECT * FROM uploads WHERE name = ?'),
  messageByMedia: db.prepare('SELECT * FROM messages WHERE image = ? OR audio = ? LIMIT 1'),
  storyByImage: db.prepare('SELECT * FROM stories WHERE image = ? LIMIT 1'),
  orphanUploads: db.prepare(`
    SELECT name FROM uploads WHERE created_at < ?
      AND NOT EXISTS (SELECT 1 FROM messages WHERE image = uploads.name OR audio = uploads.name)
      AND NOT EXISTS (SELECT 1 FROM stories WHERE image = uploads.name)
      AND NOT EXISTS (SELECT 1 FROM users WHERE avatar = uploads.name)
      AND NOT EXISTS (SELECT 1 FROM attachments WHERE name = uploads.name)`),
  attachmentByName: db.prepare('SELECT 1 FROM attachments WHERE name = ?'),

  friendRow: db.prepare(`
    SELECT * FROM friendships
    WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)`),
  friendRowsFor: db.prepare('SELECT * FROM friendships WHERE requester_id = ? OR addressee_id = ?'),
  addFriendRequest: db.prepare(
    "INSERT INTO friendships (requester_id, addressee_id, status, created_at) VALUES (?, ?, 'pending', ?)"
  ),
  acceptFriend: db.prepare(
    "UPDATE friendships SET status = 'accepted' WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'"
  ),
  deleteFriendRow: db.prepare(
    'DELETE FROM friendships WHERE requester_id = ? AND addressee_id = ? AND status = ?'
  ),

  addStory: db.prepare(
    'INSERT INTO stories (user_id, kind, text, bg, image, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ),
  storyById: db.prepare('SELECT * FROM stories WHERE id = ? AND expires_at > ?'),
  activeStories: db.prepare(`
    SELECT st.*, u.display_name, u.is_anon, u.avatar AS user_avatar FROM stories st
    JOIN users u ON u.id = st.user_id
    WHERE st.expires_at > ? ORDER BY st.id`),
  countUserStories: db.prepare('SELECT COUNT(*) AS n FROM stories WHERE user_id = ? AND expires_at > ?'),
  deleteStory: db.prepare('DELETE FROM stories WHERE id = ? AND user_id = ?'),
  purgeStories: db.prepare('DELETE FROM stories WHERE expires_at <= ?'),
  addView: db.prepare('INSERT OR IGNORE INTO story_views (story_id, user_id, viewed_at) VALUES (?, ?, ?)'),
  storyViewers: db.prepare(`
    SELECT u.id, u.display_name, u.is_anon, v.viewed_at FROM story_views v
    JOIN users u ON u.id = v.user_id WHERE v.story_id = ? ORDER BY v.viewed_at DESC`),
  deleteUpload: db.prepare('DELETE FROM uploads WHERE name = ?'),
  messageById: db.prepare(`
    SELECT m.*, u.display_name, u.is_anon, u.avatar FROM messages m
    JOIN users u ON u.id = m.sender_id WHERE m.id = ?`),
  roomHistory: db.prepare(`
    SELECT m.*, u.display_name, u.is_anon, u.avatar FROM messages m
    JOIN users u ON u.id = m.sender_id
    WHERE m.room_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`),
  dmHistory: db.prepare(`
    SELECT m.*, u.display_name, u.is_anon, u.avatar FROM messages m
    JOIN users u ON u.id = m.sender_id
    WHERE m.room_id IS NULL AND m.group_id IS NULL
      AND ((m.sender_id = ? AND m.recipient_id = ?) OR (m.sender_id = ? AND m.recipient_id = ?))
      AND m.id < ?
    ORDER BY m.id DESC LIMIT ?`),
};

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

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
// The short preview of a quoted message shown above a reply.
const toReplyPreview = (r) => ({
  id: r.id,
  senderId: r.sender_id,
  senderName: r.display_name,
  body: r.deleted ? '' : r.body.slice(0, REPLY_SNIPPET),
  image: !r.deleted && !!r.image,
  audio: !r.deleted && !!r.audio,
  deleted: !!r.deleted,
});

const placeholders = (n) => Array.from({ length: n }, () => '?').join(',');

// Fill in reactions ([{ userId, emoji }]) and reply previews for a list of messages, one query each.
function hydrate(messages) {
  if (!messages.length) return messages;
  const byId = new Map(messages.map((m) => [m.id, m]));
  const rows = db.prepare(
    `SELECT message_id, user_id, emoji FROM reactions WHERE message_id IN (${placeholders(byId.size)}) ORDER BY created_at`
  ).all(...byId.keys());
  for (const r of rows) byId.get(r.message_id).reactions.push({ userId: r.user_id, emoji: r.emoji });

  const quotedIds = [...new Set(messages.map((m) => m.replyToId).filter((id) => id != null))];
  if (quotedIds.length) {
    const quoted = new Map(db.prepare(`
      SELECT m.id, m.sender_id, m.body, m.image, m.audio, m.deleted, u.display_name FROM messages m
      JOIN users u ON u.id = m.sender_id WHERE m.id IN (${placeholders(quotedIds.length)})`
    ).all(...quotedIds).map((r) => [r.id, toReplyPreview(r)]));
    for (const m of messages) {
      if (m.replyToId == null) continue;
      // the original was removed entirely (e.g. its group was deleted): show it as deleted
      m.replyTo = quoted.get(m.replyToId)
        ?? { id: m.replyToId, senderId: null, senderName: '', body: '', image: false, audio: false, deleted: true };
    }
  }
  return messages;
}

export function createUser({ username, displayName, passwordHash, isAnon }) {
  const { lastInsertRowid } = s.createUser.run(
    username, displayName, passwordHash ?? null, isAnon ? 1 : 0, Date.now()
  );
  return s.userById.get(lastInsertRowid);
}

export const getUser = (id) => s.userById.get(id);
export const findUserByUsername = (username) => s.userByUsername.get(username);
export const listRegisteredUsers = () => s.registeredUsers.all();
export const setLastSeen = (userId) => s.setLastSeen.run(Date.now(), userId);

export function createSession(token, userId, ttlMs) {
  s.createSession.run(hashToken(token), userId, Date.now() + ttlMs);
}
export const getSessionUser = (token) => s.sessionUser.get(hashToken(token), Date.now());
export const deleteSession = (token) => s.deleteSession.run(hashToken(token));
export const purgeExpiredSessions = () => s.purgeSessions.run(Date.now());
export const extendSession = (token, ttlMs) => s.extendSession.run(Date.now() + ttlMs, hashToken(token));

// Turn an anonymous user into a registered member. Returns the updated user, or null if not anonymous.
export function makeMember(id, { username, displayName, passwordHash }) {
  const { changes } = s.makeMember.run(username, displayName, passwordHash, id);
  return changes ? s.userById.get(id) : null;
}

export const listRooms = () => s.listRooms.all();
export const getRoom = (id) => s.roomById.get(id);
export function createRoom(name, userId) {
  const { lastInsertRowid } = s.createRoom.run(name, userId, Date.now());
  return s.roomById.get(lastInsertRowid);
}

export function addMessage({
  roomId = null, groupId = null, senderId, recipientId = null, body, image = null, audio = null, audioMs = null, system = false,
  replyTo = null,
}) {
  const { lastInsertRowid } = s.addMessage.run(
    roomId, groupId, senderId, recipientId, body, image, audio, audioMs, system ? 1 : 0, replyTo, Date.now()
  );
  return hydrate([toMessage(s.messageById.get(lastInsertRowid))])[0];
}

// ---------- group chats ----------

export function createGroup(name, ownerId, memberIds) {
  const now = Date.now();
  db.exec('BEGIN');
  try {
    const gid = Number(s.createGroup.run(name, ownerId, now).lastInsertRowid);
    for (const uid of [ownerId, ...memberIds]) s.addGroupMember.run(gid, uid, now);
    db.exec('COMMIT');
    return gid;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export const getGroup = (id) => s.groupById.get(id);
export const isGroupMember = (gid, uid) => !!s.isGroupMember.get(gid, uid);
export const addGroupMember = (gid, uid) => s.addGroupMember.run(gid, uid, Date.now()).changes > 0;
export const removeGroupMember = (gid, uid) => s.removeGroupMember.run(gid, uid).changes > 0;
export const renameGroup = (gid, name) => s.renameGroup.run(name, gid);
export const setGroupOwner = (gid, uid) => s.setGroupOwner.run(uid, gid);
export const groupMemberIds = (gid) => s.groupMembers.all(gid).map((r) => r.id);
export const groupIdsFor = (uid) => s.groupIdsFor.all(uid).map((r) => r.group_id);

export function deleteGroup(gid) {
  s.deleteGroupMessages.run(gid);
  s.deleteGroup.run(gid);
}

export function groupPayload(gid) {
  const g = s.groupById.get(gid);
  if (!g) return null;
  return {
    id: g.id,
    name: g.name,
    ownerId: g.owner_id,
    members: s.groupMembers.all(gid).map((r) => ({ id: r.id, displayName: r.display_name, isAnon: !!r.is_anon, avatar: r.avatar ?? null })),
  };
}
export const groupsFor = (uid) => groupIdsFor(uid).map(groupPayload).filter(Boolean);

// ---------- history (newest page first; `before` = load messages older than this id) ----------

const NO_CURSOR = Number.MAX_SAFE_INTEGER;
// Fetch one extra row to know whether there is more history beyond this page.
function page(rows, limit) {
  const hasMore = rows.length > limit;
  return { messages: hydrate(rows.slice(0, limit).reverse().map(toMessage)), hasMore };
}
export const groupHistory = (gid, { before = NO_CURSOR, limit = 50 } = {}) =>
  page(s.groupHistory.all(gid, before, limit + 1), limit);
export const roomHistory = (roomId, { before = NO_CURSOR, limit = 50 } = {}) =>
  page(s.roomHistory.all(roomId, before, limit + 1), limit);
export const dmHistory = (a, b, { before = NO_CURSOR, limit = 50 } = {}) =>
  page(s.dmHistory.all(a, b, b, a, before, limit + 1), limit);

// ---------- blocking & reports ----------

export const blockUser = (blocker, blocked) => s.addBlock.run(blocker, blocked, Date.now()).changes > 0;
export const unblockUser = (blocker, blocked) => s.removeBlock.run(blocker, blocked).changes > 0;
export const blockedIds = (blocker) => s.blockedBy.all(blocker).map((r) => r.blocked_id);
// True if either person has blocked the other.
export const isBlockedEitherWay = (a, b) => !!s.blockBetween.get(a, b, b, a);

export function addReport({ reporterId, reportedId, reportedName, messageId = null, messageBody = null, reason, details = null }) {
  return Number(s.addReport.run(reporterId, reportedId, reportedName, messageId, messageBody, reason, details, Date.now()).lastInsertRowid);
}
export const countRecentReports = (reporterId, sinceMs) => s.countRecentReports.get(reporterId, Date.now() - sinceMs).n;

// ---------- reactions & profile pictures ----------

export const getMessageRow = (id) => s.getMessageRow.get(id);
export function setReaction(messageId, userId, emoji) {
  if (emoji) s.upsertReaction.run(messageId, userId, emoji, Date.now());
  else s.deleteReaction.run(messageId, userId);
  return s.reactionsFor.all(messageId).map((r) => ({ userId: r.user_id, emoji: r.emoji }));
}

// ---------- edit / delete / read receipts ----------

// The full message (with reactions) as clients see it.
export const getMessage = (id) => {
  const row = s.messageById.get(id);
  return row ? hydrate([toMessage(row)])[0] : null;
};
export const editMessage = (id, body) => s.editMessage.run(body, Date.now(), id).changes > 0;
export function deleteMessage(id) {
  s.deleteMessage.run(id);
  s.deleteReactionsFor.run(id);
}

export const setRead = (userId, convKey, messageId) => s.setRead.run(userId, convKey, messageId, Date.now());
export const readsFor = (convKey) => s.readsFor.all(convKey).map((r) => ({ userId: r.user_id, messageId: r.last_read_id }));

export const setAvatar = (userId, name) => s.setAvatar.run(name, userId);
export const isAvatar = (name) => !!s.userByAvatar.get(name);

export const addUpload = (name, userId) => s.addUpload.run(name, userId, Date.now());
export const getUpload = (name) => s.getUpload.get(name);
export const messageByMedia = (name) => s.messageByMedia.get(name, name);
export const storyByImage = (name) => s.storyByImage.get(name);
// True if an uploaded file is already attached to a message or story.
export const isUploadUsed = (name) =>
  !!(s.messageByMedia.get(name, name) || s.storyByImage.get(name) || s.userByAvatar.get(name) || s.attachmentByName.get(name));
// True if a file is a photo on a post, listing or event (public to signed-in users).
export const isAttachment = (name) => !!s.attachmentByName.get(name);
// The raw database handle, for feature modules that keep their own tables (see social.js).
export const raw = db;

// ---------- friends ----------

// The friendship row between two users, if any.
export const getFriendship = (a, b) => s.friendRow.get(a, b, b, a);

// For one user: [{ userId, status: 'friends' | 'outgoing' | 'incoming' }]
export function friendsFor(userId) {
  return s.friendRowsFor.all(userId, userId).map((r) => {
    const mine = r.requester_id === userId;
    return {
      userId: mine ? r.addressee_id : r.requester_id,
      status: r.status === 'accepted' ? 'friends' : mine ? 'outgoing' : 'incoming',
    };
  });
}

export const addFriendRequest = (from, to) => s.addFriendRequest.run(from, to, Date.now());
export const acceptFriendRequest = (from, to) => s.acceptFriend.run(from, to).changes > 0;
export const deleteFriendship = (requester, addressee, status) =>
  s.deleteFriendRow.run(requester, addressee, status).changes > 0;

// ---------- stories ----------

const toStory = (r) => ({
  id: r.id,
  userId: r.user_id,
  user: { id: r.user_id, displayName: r.display_name, isAnon: !!r.is_anon, avatar: r.user_avatar ?? null },
  kind: r.kind,
  text: r.text,
  bg: r.bg,
  image: r.image,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
});

export function addStory({ userId, kind, text = null, bg = null, image = null, ttlMs }) {
  const now = Date.now();
  s.addStory.run(userId, kind, text, bg, image, now, now + ttlMs);
}
export const getStory = (id) => s.storyById.get(id, Date.now());
export const activeStories = () => s.activeStories.all(Date.now()).map(toStory);
export const countUserStories = (userId) => s.countUserStories.get(userId, Date.now()).n;
export const deleteStory = (id, userId) => s.deleteStory.run(id, userId).changes > 0;
export const purgeExpiredStories = () => s.purgeStories.run(Date.now()).changes;
export const addStoryView = (storyId, userId) => s.addView.run(storyId, userId, Date.now());
export const storyViewers = (storyId) =>
  s.storyViewers.all(storyId).map((r) => ({ id: r.id, displayName: r.display_name, isAnon: !!r.is_anon, viewedAt: r.viewed_at }));

// Uploaded files never attached to a message (abandoned), older than maxAgeMs.
export function removeOrphanUploads(maxAgeMs) {
  const names = s.orphanUploads.all(Date.now() - maxAgeMs).map((r) => r.name);
  for (const name of names) {
    fs.rmSync(path.join(uploadsDir, name), { force: true });
    s.deleteUpload.run(name);
  }
  return names.length;
}
