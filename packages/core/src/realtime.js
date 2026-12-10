// Live updates from the server to browsers.
//
// Every browser tab listens on two channels: "global" (things everyone sees) and its own
// "user:<id>" channel. A message can be narrowed to one tab (c), skip one tab (x) or skip some
// people (xu); the tab's code drops what isn't for it.
//
// On Vercel this is Ably (set ABLY_API_KEY). Locally, without a key, the dev server streams
// the same messages itself (Server-Sent Events), so everything can be tested offline.
import crypto from 'node:crypto';

const PREFIX = 'textug:';
export const GLOBAL = 'global';
export const channelName = (ch) => PREFIX + ch;

// ---------- Ably ----------

function ablyProvider(key) {
  let rest = null;
  // @ably/pubsub-server: Ably accounts on per-user (MAU) pricing refuse the older "ably" package.
  const client = async () => {
    if (!rest) {
      const { createHttpClient } = await import('@ably/pubsub-server');
      rest = createHttpClient({ key });
    }
    return rest;
  };
  return {
    name: 'ably',
    async publish(batch) {
      const r = await client();
      const byChannel = new Map();
      for (const { channel, name, data } of batch) {
        if (!byChannel.has(channel)) byChannel.set(channel, []);
        byChannel.get(channel).push({ name, data });
      }
      await Promise.all([...byChannel].map(([ch, msgs]) => r.channels.get(channelName(ch)).publish(msgs)));
    },
    // Map of userId -> Set of tab ids that are online right now.
    async online() {
      const r = await client();
      const out = new Map();
      let page = await r.channels.get(channelName(GLOBAL)).presence.get({ limit: 1000 });
      for (;;) {
        for (const m of page.items) {
          const uid = Number(m.clientId);
          if (!out.has(uid)) out.set(uid, new Set());
          if (m.data?.conn) out.get(uid).add(m.data.conn);
        }
        if (!page.hasNext()) break;
        page = await page.next();
      }
      return out;
    },
    // A short-lived permission slip for one tab: listen on global + your own channel, and say you're online.
    async token(user) {
      const r = await client();
      return r.auth.createTokenRequest({
        clientId: String(user.id),
        ttl: 60 * 60 * 1000,
        capability: JSON.stringify({
          [channelName(GLOBAL)]: ['subscribe', 'presence'],
          [channelName(`user:${user.id}`)]: ['subscribe'],
        }),
      });
    },
    clientConfig: () => ({ provider: 'ably', prefix: PREFIX }),
    // For /api/health: prove the key works (Ably rejects a bad or limited key here).
    async check() {
      const r = await client();
      await r.auth.requestToken({ clientId: 'health-check', ttl: 60 * 1000 });
      await r.channels.get(channelName('health')).publish('ping', { at: Date.now() }); // Ably takes text, objects or binary, not bare numbers
    },
  };
}

// ---------- local (dev server only) ----------

function localProvider() {
  const subscribers = new Map(); // channel -> Set(send)
  const tabs = new Map(); // conn -> { userId, send }
  const deliver = (channel, name, data) => {
    for (const send of subscribers.get(channel) ?? []) send(name, data);
  };
  return {
    name: 'local',
    async publish(batch) { for (const { channel, name, data } of batch) deliver(channel, name, data); },
    async online() {
      const out = new Map();
      for (const [conn, { userId }] of tabs) {
        if (!out.has(userId)) out.set(userId, new Set());
        out.get(userId).add(conn);
      }
      return out;
    },
    async token() { return null; },
    async check() {},
    clientConfig: () => ({ provider: 'local' }),
    // Called by the dev server's /api/realtime/stream route for one tab.
    attach({ conn, userId, send }) {
      const channels = [GLOBAL, `user:${userId}`];
      for (const ch of channels) {
        if (!subscribers.has(ch)) subscribers.set(ch, new Set());
        subscribers.get(ch).add(send);
      }
      tabs.set(conn, { userId, send });
      deliver(GLOBAL, '__presence', { action: 'enter', userId, conn });
      return () => {
        for (const ch of channels) subscribers.get(ch)?.delete(send);
        tabs.delete(conn);
        deliver(GLOBAL, '__presence', { action: 'leave', userId, conn });
      };
    },
  };
}

const key = process.env.ABLY_API_KEY;
export const realtime = key ? ablyProvider(key) : localProvider();
if (!key && process.env.VERCEL) console.warn('ABLY_API_KEY is not set: live updates will not work on Vercel.');

export const newId = () => crypto.randomUUID();
