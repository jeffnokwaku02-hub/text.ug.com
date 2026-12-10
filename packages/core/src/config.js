// Settings shared by every part of the server.
export const DAY = 24 * 60 * 60 * 1000;
export const IS_PROD = process.env.NODE_ENV === 'production' || !!process.env.VERCEL;
export const MEMBER_SESSION_MS = 30 * DAY;
export const ANON_SESSION_MS = 1 * DAY;

export const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
export const ROOM_RE = /^[a-zA-Z0-9_-]{2,24}$/;
export const MAX_MESSAGE = 2000;
// Vercel functions accept request bodies up to 4.5 MB; the browser shrinks bigger photos first.
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const REACTIONS = new Set(['👍', '❤️', '😂', '😮', '😢', '😡']);
export const MAX_VOICE_MS = 2 * 60 * 1000;
export const STORY_TTL_MS = DAY;
export const MAX_ACTIVE_STORIES = 20;
export const STORY_BGS = new Set(['indigo', 'sunset', 'ocean', 'forest', 'berry', 'charcoal']);
export const MEDIA_NAME_RE = /^[a-f0-9]{32}\.(png|jpg|gif|webp|webm|ogg|m4a)$/;
export const MEDIA_MIME = {
  png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/mp4',
};
export const IMAGE_EXTS = new Set(['png', 'jpg', 'gif', 'webp']);
export const AUDIO_EXTS = new Set(['webm', 'ogg', 'm4a']);
export const extOf = (name) => name.split('.').pop();

export const CALL_RING_MS = 35 * 1000;
export const GROUP_CALL_MAX = 8;
export const GROUP_NAME_MAX = 40;
export const GROUP_MAX_MEMBERS = 50;
export const RANDOM_REMATCH_MS = 20 * 1000;

// Calls work on the same network with no setup. Across the internet, set ICE_SERVERS to a JSON
// list of STUN/TURN servers, e.g. '[{"urls":"stun:stun.l.google.com:19302"}]'.
export let ICE_SERVERS = [];
try { ICE_SERVERS = JSON.parse(process.env.ICE_SERVERS || '[]'); } catch { console.warn('ICE_SERVERS is not valid JSON; ignoring it.'); }
