// Chat actions: history, messages, typing, profile picture, reactions, edits, read receipts,
// group chats, friends, blocking, reports, stories and rooms.
import * as store from '../store.js';
import { on, ownedUpload, resolveConv, canSeeMessage, messageAudience, rowInConv, readKey } from '../rpc.js';
import { publicUser, selfUser } from '../auth.js';
import {
  DAY, ROOM_RE, MAX_MESSAGE, REACTIONS, MAX_VOICE_MS, STORY_TTL_MS, MAX_ACTIVE_STORIES, STORY_BGS,
  IMAGE_EXTS, AUDIO_EXTS, GROUP_NAME_MAX, GROUP_MAX_MEMBERS,
} from '../config.js';
import { endCallsBetween, dropUserFromGroupCall } from './calls.js';

const blockedMessage = async (me, otherId) => ((await store.blockedIds(me.id)).includes(otherId)
  ? 'You blocked this person. Unblock them first.'
  : 'You can’t contact this person.');

const historyPage = (c, me, opts) => (c.type === 'room' ? store.roomHistory(c.id, opts)
  : c.type === 'group' ? store.groupHistory(c.id, opts)
    : store.dmHistory(me.id, c.id, opts));

const sendGroups = async (io, userIds) => {
  for (const uid of new Set(userIds)) io.to(`user:${uid}`).emit('groups', await store.groupsFor(uid));
};
const groupNotice = async (io, gid, actorId, text) =>
  io.to(`group:${gid}`).emit('message', await store.addMessage({ groupId: gid, senderId: actorId, body: text, system: true }));
const cleanGroupName = (name) => (typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '');
// Validates a list of user ids to add to a group. Returns { users } or { error }.
async function pickUsers(ids, me) {
  const unique = [...new Set((Array.isArray(ids) ? ids : []).map(Number))].filter((id) => Number.isInteger(id) && id !== me.id);
  const users = await Promise.all(unique.map((id) => store.getUser(id)));
  if (users.some((u) => !u)) return { error: 'Some of those people could not be found.' };
  return { users };
}

// ----- history -----

// The newest page of a conversation, plus read receipts.
on('history', async ({ me }, conv) => {
  const c = await resolveConv(conv, me);
  if (!c) return { error: 'Conversation not found.' };
  const { messages, hasMore } = await historyPage(c, me);
  const key = readKey(c, me.id);
  const reads = key ? (await store.readsFor(key)).filter((r) => r.userId !== me.id) : [];
  return { messages, hasMore, reads };
});

// An older page, loaded when you scroll up: payload { conv, before: messageId }
on('olderMessages', async ({ me }, payload) => {
  const c = await resolveConv(payload?.conv, me);
  const before = Number(payload?.before);
  if (!c) return { error: 'Conversation not found.' };
  if (!Number.isInteger(before) || before < 1) return { error: 'Bad request.' };
  return historyPage(c, me, { before });
});

// ----- messages -----

on('message', async ({ me, io, allow }, payload) => {
  const c = await resolveConv(payload?.conv, me);
  if (!c) return { error: 'Conversation not found.' };
  const body = typeof payload.body === 'string' ? payload.body.trim() : '';
  let image = null;
  let audio = null;
  let audioMs = null;
  if (payload.image != null) {
    if (!(await ownedUpload(payload.image, me.id, IMAGE_EXTS))) return { error: 'Image not found. Try attaching it again.' };
    image = payload.image;
  }
  if (payload.audio != null) {
    if (!(await ownedUpload(payload.audio, me.id, AUDIO_EXTS))) return { error: 'Voice note not found. Try recording again.' };
    audio = payload.audio;
    audioMs = Math.round(Math.min(Math.max(Number(payload.audioMs) || 0, 0), MAX_VOICE_MS));
  }
  if (image && audio) return { error: 'Send the image and the voice note separately.' };
  if (!body && !image && !audio) return { error: 'Message is empty.' };
  if (body.length > MAX_MESSAGE) return { error: `Messages are limited to ${MAX_MESSAGE} characters.` };
  if (c.type === 'dm' && await store.isBlockedEitherWay(me.id, c.id)) return { error: await blockedMessage(me, c.id) };

  // a reply must quote a real, visible message from the same conversation
  let replyTo = null;
  if (payload.replyTo != null) {
    const quoted = await store.getMessageRow(Number(payload.replyTo));
    if (!quoted || quoted.system || quoted.deleted || !rowInConv(quoted, c, me.id)) {
      return { error: 'The message you replied to is no longer available.' };
    }
    replyTo = quoted.id;
  }
  if (!allow()) return { error: 'Slow down a little — you are sending too fast.' };

  const fields = { senderId: me.id, body, image, audio, audioMs, replyTo };
  if (c.type === 'room') {
    io.emit('message', await store.addMessage({ ...fields, roomId: c.id }));
  } else if (c.type === 'group') {
    io.to(`group:${c.id}`).emit('message', await store.addMessage({ ...fields, groupId: c.id }));
  } else {
    io.to(`user:${me.id}`).to(`user:${c.id}`).emit('message', await store.addMessage({ ...fields, recipientId: c.id }));
  }
  return { ok: true };
});

on('typing', async ({ me, io, socket }, conv) => {
  const c = await resolveConv(conv, me);
  if (!c) return;
  const who = { id: me.id, displayName: me.display_name };
  if (c.type === 'room') socket.broadcast.emit('typing', { conv: c, user: who });
  else if (c.type === 'group') socket.to(`group:${c.id}`).emit('typing', { conv: c, user: who });
  else if (!(await store.isBlockedEitherWay(me.id, c.id))) io.to(`user:${c.id}`).emit('typing', { conv: { type: 'dm', id: me.id }, user: who });
});

// ----- profile picture -----

on('setAvatar', async ({ me, io }, name) => {
  if (name != null && !(await ownedUpload(name, me.id, IMAGE_EXTS))) return { error: 'Photo not found. Try choosing it again.' };
  await store.setAvatar(me.id, name ?? null);
  const user = await store.getUser(me.id);
  io.to(`user:${me.id}`).emit('me', await selfUser(user));
  io.emit('userUpdated', publicUser(user));
  for (const gid of await store.groupIdsFor(me.id)) await sendGroups(io, await store.groupMemberIds(gid));
  return { ok: true, user: publicUser(user) };
});

// ----- reactions, edits, deletes -----

on('react', async ({ me, io, allow }, payload) => {
  const msg = await store.getMessageRow(Number(payload?.messageId));
  if (!msg || msg.system || msg.deleted || !(await canSeeMessage(msg, me.id))) return { error: 'Message not found.' };
  const emoji = payload.emoji == null ? null : String(payload.emoji);
  if (emoji !== null && !REACTIONS.has(emoji)) return { error: 'Unsupported reaction.' };
  if (!allow()) return { error: 'Slow down a little.' };
  messageAudience(io, msg).emit('reaction', { messageId: msg.id, reactions: await store.setReaction(msg.id, me.id, emoji) });
  return { ok: true };
});

const ownMessage = async (me, id) => {
  const row = await store.getMessageRow(Number(id));
  return row && row.sender_id === me.id && !row.system && !row.deleted ? row : null;
};

on('editMessage', async ({ me, io, allow }, payload) => {
  const row = await ownMessage(me, payload?.messageId);
  if (!row) return { error: 'You can only edit your own messages.' };
  if (row.audio) return { error: 'Voice notes can’t be edited.' };
  const body = typeof payload.body === 'string' ? payload.body.trim() : '';
  if (!body && !row.image) return { error: 'A message can’t be empty. Delete it instead.' };
  if (body.length > MAX_MESSAGE) return { error: `Messages are limited to ${MAX_MESSAGE} characters.` };
  if (body === row.body) return { ok: true };
  if (!allow()) return { error: 'Slow down a little.' };
  await store.editMessage(row.id, body);
  messageAudience(io, row).emit('messageUpdated', await store.getMessage(row.id));
  return { ok: true };
});

on('deleteMessage', async ({ me, io }, id) => {
  const row = await ownMessage(me, id);
  if (!row) return { error: 'You can only delete your own messages.' };
  await store.deleteMessage(row.id); // its file is removed by the daily cleanup
  messageAudience(io, row).emit('messageUpdated', await store.getMessage(row.id));
  return { ok: true };
});

// ----- read receipts (DMs and groups) -----

on('read', async ({ me, io, socket }, payload) => {
  const c = await resolveConv(payload?.conv, me);
  const key = c && readKey(c, me.id);
  if (!key) return;
  const row = await store.getMessageRow(Number(payload.messageId));
  if (!row || !rowInConv(row, c, me.id)) return;
  await store.setRead(me.id, key, row.id);
  const update = { userId: me.id, messageId: row.id };
  if (c.type === 'group') socket.to(`group:${c.id}`).emit('read', { ...update, conv: { type: 'group', id: c.id } });
  else io.to(`user:${c.id}`).emit('read', { ...update, conv: { type: 'dm', id: me.id } });
});

// ----- group chats -----

on('createGroup', async ({ me, io, allow }, payload) => {
  const name = cleanGroupName(payload?.name);
  if (!name || name.length > GROUP_NAME_MAX) return { error: `Group names are 1–${GROUP_NAME_MAX} characters.` };
  const picked = await pickUsers(payload?.members, me);
  if (picked.error) return picked;
  if (!picked.users.length) return { error: 'Pick at least one person to add.' };
  if (picked.users.length + 1 > GROUP_MAX_MEMBERS) return { error: `Groups can have up to ${GROUP_MAX_MEMBERS} members.` };
  if (!allow()) return { error: 'Slow down a little.' };

  const gid = await store.createGroup(name, me.id, picked.users.map((u) => u.id));
  await sendGroups(io, [me.id, ...picked.users.map((u) => u.id)]);
  await groupNotice(io, gid, me.id, `${me.display_name} created the group “${name}”`);
  return { group: await store.groupPayload(gid) };
});

on('groupAdd', async ({ me, io }, payload) => {
  const gid = Number(payload?.groupId);
  if (!(await store.isGroupMember(gid, me.id))) return { error: 'Group not found.' };
  const picked = await pickUsers(payload?.userIds, me);
  if (picked.error) return picked;
  const current = new Set(await store.groupMemberIds(gid));
  const added = picked.users.filter((u) => !current.has(u.id));
  if (!added.length) return { error: 'They are already in the group.' };
  if (current.size + added.length > GROUP_MAX_MEMBERS) return { error: `Groups can have up to ${GROUP_MAX_MEMBERS} members.` };
  for (const u of added) await store.addGroupMember(gid, u.id);
  await sendGroups(io, await store.groupMemberIds(gid));
  await groupNotice(io, gid, me.id, `${me.display_name} added ${added.map((u) => u.display_name).join(', ')}`);
  return { ok: true };
});

on('groupRemove', async ({ me, io }, payload) => {
  const gid = Number(payload?.groupId);
  const uid = Number(payload?.userId);
  const group = await store.getGroup(gid);
  if (!group || !(await store.isGroupMember(gid, me.id))) return { error: 'Group not found.' };
  if (group.owner_id !== me.id) return { error: 'Only the group admin can remove people.' };
  if (uid === me.id) return { error: 'Use “Leave group” to leave.' };
  const target = await store.getUser(uid);
  if (!target || !(await store.removeGroupMember(gid, uid))) return { error: 'They are not in this group.' };
  await dropUserFromGroupCall(io, gid, uid);
  await sendGroups(io, [...(await store.groupMemberIds(gid)), uid]);
  await groupNotice(io, gid, me.id, `${me.display_name} removed ${target.display_name}`);
  return { ok: true };
});

on('groupLeave', async ({ me, io }, gidRaw) => {
  const gid = Number(gidRaw);
  const group = await store.getGroup(gid);
  if (!group || !(await store.removeGroupMember(gid, me.id))) return { error: 'Group not found.' };
  await dropUserFromGroupCall(io, gid, me.id);
  const remaining = await store.groupMemberIds(gid);
  if (!remaining.length) {
    await store.deleteGroup(gid);
  } else {
    if (group.owner_id === me.id) await store.setGroupOwner(gid, remaining[0]); // longest-standing member takes over
    await groupNotice(io, gid, me.id, `${me.display_name} left the group`);
  }
  await sendGroups(io, [...remaining, me.id]);
  return { ok: true };
});

on('groupRename', async ({ me, io }, payload) => {
  const gid = Number(payload?.groupId);
  if (!(await store.isGroupMember(gid, me.id))) return { error: 'Group not found.' };
  const name = cleanGroupName(payload?.name);
  if (!name || name.length > GROUP_NAME_MAX) return { error: `Group names are 1–${GROUP_NAME_MAX} characters.` };
  await store.renameGroup(gid, name);
  await sendGroups(io, await store.groupMemberIds(gid));
  await groupNotice(io, gid, me.id, `${me.display_name} renamed the group to “${name}”`);
  return { ok: true };
});

// ----- friends -----
// payload: { action: 'request' | 'accept' | 'decline' | 'cancel' | 'remove', userId }

on('friend', async ({ me, io, allow }, payload) => {
  const otherId = Number(payload?.userId);
  const other = Number.isInteger(otherId) && otherId !== me.id ? await store.getUser(otherId) : null;
  if (!other) return { error: 'User not found.' };
  if (me.is_anon) return { error: me.owner_id ? 'Switch off anonymous mode to add friends.' : 'Go public (create an account) to add friends.', needsAccount: true };
  if (other.is_anon) return { error: 'Anonymous users can’t be added as friends.' };
  if (payload.action === 'request' && await store.isBlockedEitherWay(me.id, other.id)) return { error: await blockedMessage(me, other.id) };

  const row = await store.getFriendship(me.id, other.id);
  const incoming = row && row.status === 'pending' && row.addressee_id === me.id;
  const outgoing = row && row.status === 'pending' && row.requester_id === me.id;
  let notice = null;

  switch (payload.action) {
    case 'request':
      if (row?.status === 'accepted') return { error: 'You are already friends.' };
      if (outgoing) return { error: 'Friend request already sent.' };
      if (!allow()) return { error: 'Slow down a little.' };
      if (incoming) {
        await store.acceptFriendRequest(other.id, me.id); // they already asked you, so this accepts it
        notice = 'accepted';
      } else {
        await store.addFriendRequest(me.id, other.id);
        notice = 'request';
      }
      break;
    case 'accept':
      if (!incoming) return { error: 'No friend request to accept.' };
      await store.acceptFriendRequest(other.id, me.id);
      notice = 'accepted';
      break;
    case 'decline':
      if (!incoming) return { error: 'No friend request to decline.' };
      await store.deleteFriendship(other.id, me.id, 'pending');
      break;
    case 'cancel':
      if (!outgoing) return { error: 'No friend request to cancel.' };
      await store.deleteFriendship(me.id, other.id, 'pending');
      break;
    case 'remove':
      if (row?.status !== 'accepted') return { error: 'You are not friends.' };
      await store.deleteFriendship(row.requester_id, row.addressee_id, 'accepted');
      break;
    default:
      return { error: 'Unknown action.' };
  }

  io.to(`user:${me.id}`).emit('friends', await store.friendsFor(me.id));
  io.to(`user:${other.id}`).emit('friends', await store.friendsFor(other.id));
  if (notice) io.to(`user:${other.id}`).emit('friendNotice', { type: notice, from: { id: me.id, displayName: me.display_name } });
  return { ok: true };
});

// ----- block & report -----

// payload: { userId, blocked: true | false }
on('block', async ({ me, io }, payload) => {
  const otherId = Number(payload?.userId);
  const other = Number.isInteger(otherId) && otherId !== me.id ? await store.getUser(otherId) : null;
  if (!other) return { error: 'User not found.' };
  if (payload.blocked) {
    await store.blockUser(me.id, other.id);
    // blocking also ends any friendship or pending request between you
    const row = await store.getFriendship(me.id, other.id);
    if (row) {
      await store.deleteFriendship(row.requester_id, row.addressee_id, row.status);
      io.to(`user:${me.id}`).emit('friends', await store.friendsFor(me.id));
      io.to(`user:${other.id}`).emit('friends', await store.friendsFor(other.id));
    }
    await endCallsBetween(io, me.id, other.id); // and hangs up a call between you
  } else {
    await store.unblockUser(me.id, other.id);
  }
  io.to(`user:${me.id}`).emit('blocks', await store.blockedIds(me.id));
  return { ok: true };
});

const REPORT_REASONS = new Set(['spam', 'harassment', 'hate', 'violence', 'sexual', 'impersonation', 'other']);
// payload: { userId, messageId?, reason, details? }
on('report', async ({ me }, payload) => {
  const otherId = Number(payload?.userId);
  const other = Number.isInteger(otherId) && otherId !== me.id ? await store.getUser(otherId) : null;
  if (!other) return { error: 'User not found.' };
  const reason = String(payload.reason ?? '');
  if (!REPORT_REASONS.has(reason)) return { error: 'Pick a reason for the report.' };
  const details = typeof payload.details === 'string' ? payload.details.trim().slice(0, 1000) : '';
  let message = null;
  if (payload.messageId != null) {
    message = await store.getMessageRow(Number(payload.messageId));
    if (!message || message.sender_id !== other.id || !(await canSeeMessage(message, me.id))) return { error: 'Message not found.' };
  }
  if (await store.countRecentReports(me.id, DAY) >= 20) return { error: 'You have sent a lot of reports today. Please try again tomorrow.' };
  const id = await store.addReport({
    reporterId: me.id, reportedId: other.id, reportedName: other.display_name,
    messageId: message?.id ?? null, messageBody: message ? message.body || (message.image ? '[image]' : message.audio ? '[voice note]' : '') : null,
    reason, details: details || null,
  });
  console.log(`[report #${id}] ${me.display_name} (#${me.id}) reported ${other.display_name} (#${other.id}) for ${reason}${message ? ` · message #${message.id}` : ''}`);
  return { ok: true };
});

// ----- stories (visible to everyone for 24 hours) -----

const broadcastStories = async (io) => io.emit('stories', await store.activeStories());

on('postStory', async ({ me, io, allow }, payload) => {
  if (!allow()) return { error: 'Slow down a little — you are posting too fast.' };
  if (await store.countUserStories(me.id) >= MAX_ACTIVE_STORIES) return { error: `You can have up to ${MAX_ACTIVE_STORIES} stories at once. Delete one first.` };
  const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
  if (payload?.kind === 'text') {
    if (!text) return { error: 'Write something for your story.' };
    if (text.length > 300) return { error: 'Text stories are limited to 300 characters.' };
    const bg = STORY_BGS.has(payload.bg) ? payload.bg : 'indigo';
    await store.addStory({ userId: me.id, kind: 'text', text, bg, ttlMs: STORY_TTL_MS });
  } else if (payload?.kind === 'image') {
    if (!(await ownedUpload(payload.image, me.id, IMAGE_EXTS))) return { error: 'Photo not found. Try choosing it again.' };
    if (text.length > 200) return { error: 'Captions are limited to 200 characters.' };
    await store.addStory({ userId: me.id, kind: 'image', text: text || null, image: payload.image, ttlMs: STORY_TTL_MS });
  } else {
    return { error: 'Unknown story type.' };
  }
  await broadcastStories(io);
  return { ok: true };
});

on('deleteStory', async ({ me, io }, id) => {
  if (!(await store.deleteStory(Number(id), me.id))) return { error: 'Story not found.' };
  await broadcastStories(io);
  return { ok: true };
});

on('viewStory', async ({ me }, id) => {
  const story = await store.getStory(Number(id));
  if (story && story.user_id !== me.id) await store.addStoryView(story.id, me.id);
});

on('storyViewers', async ({ me }, id) => {
  const story = await store.getStory(Number(id));
  if (!story || story.user_id !== me.id) return { error: 'Only the owner can see who viewed a story.' };
  return { viewers: await store.storyViewers(story.id) };
});

// ----- rooms -----

on('createRoom', async ({ me, io }, name) => {
  const clean = typeof name === 'string' ? name.trim().toLowerCase().replace(/\s+/g, '-') : '';
  if (!ROOM_RE.test(clean)) return { error: 'Room names are 2–24 letters, numbers, dashes or underscores.' };
  try {
    const room = await store.createRoom(clean, me.id);
    io.emit('room', room);
    return { room };
  } catch (err) {
    if (/unique|duplicate/i.test(String(err.message)) || err.code === '23505') return { error: 'A room with that name already exists.' };
    console.error(err);
    return { error: 'Could not create room.' };
  }
});
