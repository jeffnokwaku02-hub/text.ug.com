// The public side of TextUG: the news feed (posts, likes, comments, shares), Pages, Events and
// Marketplace. Everything here is visible to everyone who is signed in. Creating things needs a
// real account; anonymous identities can read and like.
import { sql } from '../db.js';
import { on, ownedUpload } from '../rpc.js';
import { IMAGE_EXTS } from '../config.js';

const LIMITS = { post: 5000, comment: 1000, pageName: 60, about: 500, title: 100, place: 120, details: 2000, description: 2000, photos: 4 };
const PAGE_CATEGORIES = ['Club or society', 'Department', 'Hall of residence', 'Business', 'Community', 'Sports team', 'Entertainment', 'Other'];
const LISTING_CATEGORIES = ['Books & stationery', 'Electronics', 'Phones', 'Clothing & shoes', 'Furniture', 'Room & hostel', 'Food', 'Services', 'Other'];
const CONDITIONS = ['New', 'Used - like new', 'Used - good', 'Used - fair'];
const FEED_PAGE = 10;
const NO_CURSOR = 2147483647;

const clean = (v, max) => (typeof v === 'string' ? v.trim().replace(/\r\n/g, '\n').slice(0, max) : '');
const oneLine = (v, max) => clean(v, max).replace(/\s+/g, ' ');

const getPost = (id) => (Number.isInteger(id) ? sql.one('SELECT * FROM posts WHERE id = ?', [id]) : null);
const getPage = (id) => (Number.isInteger(id) ? sql.one('SELECT * FROM pages WHERE id = ?', [id]) : null);
const getEvent = (id) => (Number.isInteger(id) ? sql.one('SELECT * FROM events WHERE id = ?', [id]) : null);
const getListing = (id) => (Number.isInteger(id) ? sql.one('SELECT * FROM listings WHERE id = ?', [id]) : null);
const getComment = (id) => (Number.isInteger(id) ? sql.one('SELECT * FROM post_comments WHERE id = ?', [id]) : null);

async function userCard(id) {
  const u = await sql.one('SELECT id, display_name, is_anon, avatar FROM users WHERE id = ?', [id]);
  return u ? { id: u.id, displayName: u.display_name, isAnon: !!u.is_anon, avatar: u.avatar ?? null } : { id, displayName: 'Deleted user', isAnon: false, avatar: null };
}
const photos = async (type, id) => (await sql.all('SELECT name FROM attachments WHERE owner_type = ? AND owner_id = ? ORDER BY position', [type, id])).map((r) => r.name);
async function attach(t, type, id, names) {
  for (const [i, name] of names.entries()) await t.run('INSERT INTO attachments (name, owner_type, owner_id, position) VALUES (?, ?, ?, ?)', [name, type, id, i]);
}

// ---------- shaping rows for the browser ----------

async function pageCard(page, viewerId) {
  if (!page) return null;
  const [followers, following] = await Promise.all([
    page.followers ?? sql.one('SELECT COUNT(*) AS n FROM page_follows WHERE page_id = ?', [page.id]).then((r) => r.n),
    viewerId ? sql.one('SELECT 1 FROM page_follows WHERE page_id = ? AND user_id = ?', [page.id, viewerId]) : null,
  ]);
  return {
    id: page.id, name: page.name, category: page.category, about: page.about ?? '',
    ownerId: page.owner_id, followers, following: !!following, createdAt: page.created_at,
  };
}
const commentOut = async (c) => ({ id: c.id, postId: c.post_id, author: await userCard(c.user_id), body: c.body, createdAt: c.created_at });

async function stats(id) {
  const [counts, likers] = await Promise.all([
    sql.one(`SELECT (SELECT COUNT(*) FROM post_likes WHERE post_id = ?) AS likes,
      (SELECT COUNT(*) FROM post_comments WHERE post_id = ?) AS comments,
      (SELECT COUNT(*) FROM posts WHERE shared_id = ?) AS shares`, [id, id, id]),
    sql.all(`SELECT u.display_name FROM post_likes l JOIN users u ON u.id = l.user_id
      WHERE l.post_id = ? ORDER BY l.created_at DESC LIMIT 20`, [id]),
  ]);
  return { likes: counts.likes, comments: counts.comments, shares: counts.shares, likers: likers.map((r) => r.display_name) };
}

async function postOut(row, viewerId, { nested = false } = {}) {
  const [page, author, images] = await Promise.all([
    row.page_id ? getPage(row.page_id) : null, userCard(row.user_id), photos('post', row.id),
  ]);
  const out = { id: row.id, author, page: page ? { id: page.id, name: page.name } : null, body: row.body, images, createdAt: row.created_at };
  if (nested) return out; // the original inside a share: no counts or comments
  const [st, liked, recent, original] = await Promise.all([
    stats(row.id),
    sql.one('SELECT 1 FROM post_likes WHERE post_id = ? AND user_id = ?', [row.id, viewerId]),
    sql.all('SELECT * FROM (SELECT * FROM post_comments WHERE post_id = ? ORDER BY id DESC LIMIT 2) AS c ORDER BY id', [row.id]),
    row.is_share && row.shared_id ? getPost(row.shared_id) : null,
  ]);
  Object.assign(out, st, {
    liked: !!liked,
    recentComments: await Promise.all(recent.map(commentOut)),
    isShare: !!row.is_share,
    shared: row.is_share ? (original ? await postOut(original, viewerId, { nested: true }) : { missing: true }) : null,
  });
  return out;
}

async function eventOut(e, viewerId) {
  const [c, creator, images, mine] = await Promise.all([
    sql.one(`SELECT COUNT(*) FILTER (WHERE status = 'going') AS going, COUNT(*) FILTER (WHERE status = 'interested') AS interested
      FROM event_rsvps WHERE event_id = ?`, [e.id]),
    userCard(e.creator_id), photos('event', e.id),
    sql.one('SELECT status FROM event_rsvps WHERE event_id = ? AND user_id = ?', [e.id, viewerId]),
  ]);
  return {
    id: e.id, creator, title: e.title, startsAt: e.starts_at, place: e.place, details: e.details ?? '', image: images[0] ?? null,
    going: c.going ?? 0, interested: c.interested ?? 0, myStatus: mine?.status ?? null,
  };
}

const listingOut = async (l) => ({
  id: l.id, seller: await userCard(l.seller_id), title: l.title, price: l.price, category: l.category,
  condition: l.condition, location: l.location, description: l.description ?? '', images: await photos('listing', l.id),
  sold: !!l.sold, createdAt: l.created_at,
});

// ---------- helpers for handlers ----------

function needsAccount(me, what) {
  if (!me.is_anon) return null;
  // an anonymous identity can read and chat, but public posting is done as your real account
  return { error: me.owner_id ? `Switch off anonymous mode to ${what}.` : `Create an account to ${what}.`, needsAccount: true };
}
// Validates a list of uploaded photo names. Returns { names } or { error }.
async function checkPhotos(me, list) {
  const names = Array.isArray(list) ? [...new Set(list)] : [];
  if (names.length > LIMITS.photos) return { error: `You can add up to ${LIMITS.photos} photos.` };
  for (const n of names) if (!(await ownedUpload(n, me.id, IMAGE_EXTS))) return { error: 'A photo could not be found. Try adding it again.' };
  return { names };
}
const broadcastStats = async (io, postId) => io.emit('post:stats', { id: postId, ...(await stats(postId)) });
const SLOW = { error: 'Slow down a little.' };

// ----- feed -----

// payload: { before?, userId?, pageId? } -> { posts, hasMore }
on('feed', async ({ me }, payload) => {
  const before = Number.isInteger(payload?.before) && payload.before > 0 ? payload.before : NO_CURSOR;
  const userId = Number(payload?.userId);
  const pageId = Number(payload?.pageId);
  const rows = Number.isInteger(pageId) && pageId > 0
    ? await sql.all('SELECT * FROM posts WHERE page_id = ? AND id < ? ORDER BY id DESC LIMIT ?', [pageId, before, FEED_PAGE + 1])
    : Number.isInteger(userId) && userId > 0
      ? await sql.all('SELECT * FROM posts WHERE user_id = ? AND page_id IS NULL AND id < ? ORDER BY id DESC LIMIT ?', [userId, before, FEED_PAGE + 1])
      : await sql.all('SELECT * FROM posts WHERE id < ? ORDER BY id DESC LIMIT ?', [before, FEED_PAGE + 1]);
  return { posts: await Promise.all(rows.slice(0, FEED_PAGE).map((r) => postOut(r, me.id))), hasMore: rows.length > FEED_PAGE };
});

// payload: { body, images: [names], pageId? }
on('post:create', async ({ me, io, allow }, payload) => {
  const blocked = needsAccount(me, 'post');
  if (blocked) return blocked;
  const body = clean(payload?.body, LIMITS.post);
  const pics = await checkPhotos(me, payload?.images);
  if (pics.error) return pics;
  if (!body && !pics.names.length) return { error: 'Write something or add a photo.' };
  let pageId = null;
  if (payload.pageId != null) {
    const page = await getPage(Number(payload.pageId));
    if (!page || page.owner_id !== me.id) return { error: 'You can only post as a page you manage.' };
    pageId = page.id;
  }
  if (!allow()) return SLOW;
  const id = await sql.tx(async (t) => {
    const { id: postId } = await t.one('INSERT INTO posts (user_id, page_id, body, is_share, shared_id, created_at) VALUES (?, ?, ?, 0, NULL, ?) RETURNING id',
      [me.id, pageId, body, Date.now()]);
    await attach(t, 'post', postId, pics.names);
    return postId;
  });
  const post = await postOut(await getPost(id), 0);
  io.emit('post:new', post);
  return { ok: true, post: { ...post, liked: false } };
});

// payload: { postId, body? }
on('post:share', async ({ me, io, allow }, payload) => {
  const blocked = needsAccount(me, 'share posts');
  if (blocked) return blocked;
  let original = await getPost(Number(payload?.postId));
  if (original?.is_share && original.shared_id) original = await getPost(original.shared_id); // share the original, not the share
  if (!original) return { error: 'That post is no longer available.' };
  const body = clean(payload.body, LIMITS.post);
  if (!allow()) return SLOW;
  const { id } = await sql.one('INSERT INTO posts (user_id, page_id, body, is_share, shared_id, created_at) VALUES (?, NULL, ?, 1, ?, ?) RETURNING id',
    [me.id, body, original.id, Date.now()]);
  io.emit('post:new', await postOut(await getPost(id), 0));
  await broadcastStats(io, original.id);
  return { ok: true };
});

on('post:delete', async ({ me, io }, id) => {
  const post = await getPost(Number(id));
  if (!post || post.user_id !== me.id) return { error: 'You can only delete your own posts.' };
  await sql.run("DELETE FROM attachments WHERE owner_type = 'post' AND owner_id = ?", [post.id]);
  await sql.run('DELETE FROM posts WHERE id = ?', [post.id]); // likes and comments go too; shares show "unavailable"
  io.emit('post:deleted', { id: post.id });
  if (post.shared_id) await broadcastStats(io, post.shared_id);
  return { ok: true };
});

// payload: { postId, liked }
on('post:like', async ({ me, io, allow }, payload) => {
  const post = await getPost(Number(payload?.postId));
  if (!post) return { error: 'That post is no longer available.' };
  if (!allow()) return SLOW;
  if (payload.liked) await sql.run('INSERT INTO post_likes (post_id, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [post.id, me.id, Date.now()]);
  else await sql.run('DELETE FROM post_likes WHERE post_id = ? AND user_id = ?', [post.id, me.id]);
  await broadcastStats(io, post.id);
  return { ok: true, liked: !!payload.liked };
});

on('post:comments', async (_c, postId) => {
  const post = await getPost(Number(postId));
  if (!post) return { error: 'That post is no longer available.' };
  return { comments: await Promise.all((await sql.all('SELECT * FROM post_comments WHERE post_id = ? ORDER BY id', [post.id])).map(commentOut)) };
});

// payload: { postId, body }
on('comment:add', async ({ me, io, allow }, payload) => {
  const blocked = needsAccount(me, 'comment');
  if (blocked) return blocked;
  const post = await getPost(Number(payload?.postId));
  if (!post) return { error: 'That post is no longer available.' };
  const body = clean(payload.body, LIMITS.comment);
  if (!body) return { error: 'Write a comment first.' };
  if (!allow()) return SLOW;
  const row = await sql.one('INSERT INTO post_comments (post_id, user_id, body, created_at) VALUES (?, ?, ?, ?) RETURNING *', [post.id, me.id, body, Date.now()]);
  io.emit('comment:new', await commentOut(row));
  await broadcastStats(io, post.id);
  return { ok: true };
});

// You can delete your own comments, and any comment on your own post.
on('comment:delete', async ({ me, io }, id) => {
  const c = await getComment(Number(id));
  const post = c && await getPost(c.post_id);
  if (!c || (c.user_id !== me.id && post?.user_id !== me.id)) return { error: 'You can’t delete that comment.' };
  await sql.run('DELETE FROM post_comments WHERE id = ?', [c.id]);
  io.emit('comment:deleted', { id: c.id, postId: c.post_id });
  await broadcastStats(io, c.post_id);
  return { ok: true };
});

// ----- pages -----

on('pages', async ({ me }) => {
  const [rows, following] = await Promise.all([
    sql.all(`SELECT p.*, (SELECT COUNT(*) FROM page_follows f WHERE f.page_id = p.id) AS followers
      FROM pages p ORDER BY followers DESC, p.id DESC`),
    sql.all('SELECT page_id FROM page_follows WHERE user_id = ?', [me.id]),
  ]);
  const mine = new Set(following.map((r) => r.page_id));
  return {
    pages: await Promise.all(rows.map(async (p) => ({ ...(await pageCard(p, 0)), following: mine.has(p.id) }))),
    categories: PAGE_CATEGORIES,
  };
});

on('page:get', async ({ me }, id) => {
  const page = await getPage(Number(id));
  return page ? { page: await pageCard(page, me.id) } : { error: 'Page not found.' };
});

// payload: { name, category, about }
on('page:create', async ({ me, io, allow }, payload) => {
  const blocked = needsAccount(me, 'create a page');
  if (blocked) return blocked;
  const name = oneLine(payload?.name, LIMITS.pageName);
  const category = PAGE_CATEGORIES.includes(payload?.category) ? payload.category : null;
  const about = clean(payload?.about, LIMITS.about);
  if (name.length < 2) return { error: 'Give your page a name (at least 2 characters).' };
  if (!category) return { error: 'Pick a category.' };
  if (!allow()) return SLOW;
  const page = await sql.one('INSERT INTO pages (owner_id, name, category, about, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *',
    [me.id, name, category, about || null, Date.now()]);
  await sql.run('INSERT INTO page_follows (page_id, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [page.id, me.id, Date.now()]);
  io.emit('pages:changed');
  return { ok: true, page: await pageCard(page, me.id) };
});

// payload: { pageId, following }
on('page:follow', async ({ me, io }, payload) => {
  const page = await getPage(Number(payload?.pageId));
  if (!page) return { error: 'Page not found.' };
  if (payload.following) await sql.run('INSERT INTO page_follows (page_id, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [page.id, me.id, Date.now()]);
  else await sql.run('DELETE FROM page_follows WHERE page_id = ? AND user_id = ?', [page.id, me.id]);
  io.emit('pages:changed');
  return { ok: true, page: await pageCard(page, me.id) };
});

on('page:delete', async ({ me, io }, id) => {
  const page = await getPage(Number(id));
  if (!page || page.owner_id !== me.id) return { error: 'Only the person who created a page can delete it.' };
  const postIds = (await sql.all('SELECT id FROM posts WHERE page_id = ?', [page.id])).map((r) => r.id);
  await sql.tx(async (t) => {
    for (const pid of postIds) await t.run("DELETE FROM attachments WHERE owner_type = 'post' AND owner_id = ?", [pid]);
    await t.run('DELETE FROM pages WHERE id = ?', [page.id]); // its posts go too
  });
  for (const pid of postIds) io.emit('post:deleted', { id: pid });
  io.emit('pages:changed');
  return { ok: true };
});

// ----- events -----

// Upcoming events, plus ones that started in the last 12 hours.
on('events', async ({ me }) => ({
  events: await Promise.all((await sql.all('SELECT * FROM events WHERE starts_at > ? ORDER BY starts_at LIMIT 200', [Date.now() - 12 * 3600 * 1000]))
    .map((e) => eventOut(e, me.id))),
}));

// payload: { title, startsAt (ms), place, details, image? }
on('event:create', async ({ me, io, allow }, payload) => {
  const blocked = needsAccount(me, 'create an event');
  if (blocked) return blocked;
  const title = oneLine(payload?.title, LIMITS.title);
  const place = oneLine(payload?.place, LIMITS.place);
  const details = clean(payload?.details, LIMITS.details);
  const startsAt = Number(payload?.startsAt);
  if (title.length < 3) return { error: 'Give the event a title.' };
  if (!place) return { error: 'Say where the event is.' };
  if (!Number.isFinite(startsAt) || startsAt < Date.now() - 60 * 1000) return { error: 'Pick a date and time in the future.' };
  if (startsAt > Date.now() + 2 * 365 * 24 * 3600 * 1000) return { error: 'Events can be up to 2 years ahead.' };
  const pics = await checkPhotos(me, payload?.image ? [payload.image] : []);
  if (pics.error) return pics;
  if (!allow()) return SLOW;
  const id = await sql.tx(async (t) => {
    const { id: eventId } = await t.one('INSERT INTO events (creator_id, title, starts_at, place, details, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
      [me.id, title, Math.round(startsAt), place, details || null, Date.now()]);
    await attach(t, 'event', eventId, pics.names);
    await t.run("INSERT INTO event_rsvps (event_id, user_id, status) VALUES (?, ?, 'going')", [eventId, me.id]); // the host is going
    return eventId;
  });
  io.emit('events:changed');
  return { ok: true, event: await eventOut(await getEvent(id), me.id) };
});

// payload: { eventId, status: 'going' | 'interested' | null }
on('event:rsvp', async ({ me, io }, payload) => {
  const event = await getEvent(Number(payload?.eventId));
  if (!event) return { error: 'Event not found.' };
  const status = ['going', 'interested'].includes(payload.status) ? payload.status : null;
  if (status) {
    await sql.run(`INSERT INTO event_rsvps (event_id, user_id, status) VALUES (?, ?, ?)
      ON CONFLICT (event_id, user_id) DO UPDATE SET status = excluded.status`, [event.id, me.id, status]);
  } else {
    await sql.run('DELETE FROM event_rsvps WHERE event_id = ? AND user_id = ?', [event.id, me.id]);
  }
  io.emit('events:changed');
  return { ok: true, event: await eventOut(event, me.id) };
});

on('event:delete', async ({ me, io }, id) => {
  const event = await getEvent(Number(id));
  if (!event || event.creator_id !== me.id) return { error: 'Only the host can cancel an event.' };
  await sql.run("DELETE FROM attachments WHERE owner_type = 'event' AND owner_id = ?", [event.id]);
  await sql.run('DELETE FROM events WHERE id = ?', [event.id]);
  io.emit('events:changed');
  return { ok: true };
});

// ----- marketplace -----

on('listings', async ({ me }) => ({
  listings: await Promise.all((await sql.all('SELECT * FROM listings WHERE sold = 0 OR seller_id = ? ORDER BY id DESC LIMIT 300', [me.id])).map(listingOut)),
  categories: LISTING_CATEGORIES, conditions: CONDITIONS,
}));

// payload: { title, price (GH₵, number), category, condition, location, description, images }
on('listing:create', async ({ me, io, allow }, payload) => {
  const blocked = needsAccount(me, 'sell on Marketplace');
  if (blocked) return blocked;
  const title = oneLine(payload?.title, LIMITS.title);
  const price = Math.round(Number(payload?.price) * 100);
  const category = LISTING_CATEGORIES.includes(payload?.category) ? payload.category : null;
  const condition = CONDITIONS.includes(payload?.condition) ? payload.condition : null;
  const location = oneLine(payload?.location, LIMITS.place);
  const description = clean(payload?.description, LIMITS.description);
  if (title.length < 3) return { error: 'Give your listing a title.' };
  if (!Number.isFinite(price) || price < 0 || price > 1e9) return { error: 'Enter a price between GH₵ 0 and GH₵ 10,000,000.' };
  if (!category) return { error: 'Pick a category.' };
  if (!condition) return { error: 'Pick the condition.' };
  if (!location) return { error: 'Say where the buyer can pick it up.' };
  const pics = await checkPhotos(me, payload?.images);
  if (pics.error) return pics;
  if (!pics.names.length) return { error: 'Add at least one photo.' };
  if (!allow()) return SLOW;
  const id = await sql.tx(async (t) => {
    const { id: listingId } = await t.one(`INSERT INTO listings (seller_id, title, price, category, condition, location, description, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`, [me.id, title, price, category, condition, location, description || null, Date.now()]);
    await attach(t, 'listing', listingId, pics.names);
    return listingId;
  });
  io.emit('listings:changed');
  return { ok: true, listing: await listingOut(await getListing(id)) };
});

// payload: { listingId, sold }
on('listing:sold', async ({ me, io }, payload) => {
  const l = await getListing(Number(payload?.listingId));
  if (!l || l.seller_id !== me.id) return { error: 'Only the seller can change this listing.' };
  await sql.run('UPDATE listings SET sold = ? WHERE id = ?', [payload.sold ? 1 : 0, l.id]);
  io.emit('listings:changed');
  return { ok: true, listing: await listingOut(await getListing(l.id)) };
});

on('listing:delete', async ({ me, io }, id) => {
  const l = await getListing(Number(id));
  if (!l || l.seller_id !== me.id) return { error: 'Only the seller can delete this listing.' };
  await sql.run("DELETE FROM attachments WHERE owner_type = 'listing' AND owner_id = ?", [l.id]);
  await sql.run('DELETE FROM listings WHERE id = ?', [l.id]);
  io.emit('listings:changed');
  return { ok: true };
});
