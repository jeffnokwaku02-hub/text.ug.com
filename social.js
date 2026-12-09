// The public, Facebook-style side of TextUG: the news feed (posts, likes, comments, shares),
// Pages, Events and Marketplace. Everything here is visible to everyone who is signed in.
// Creating things needs a real account; anonymous visitors can read and like.
import * as db from './db.js';

const sql = db.raw;

sql.exec(`
  CREATE TABLE IF NOT EXISTS pages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    category   TEXT NOT NULL,
    about      TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS page_follows (
    page_id    INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (page_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS posts (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    page_id    INTEGER REFERENCES pages(id) ON DELETE CASCADE,   -- posted as this page
    body       TEXT NOT NULL DEFAULT '',
    is_share   INTEGER NOT NULL DEFAULT 0,
    shared_id  INTEGER REFERENCES posts(id) ON DELETE SET NULL,  -- the original, for shares
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_posts_user ON posts(user_id, id);
  CREATE INDEX IF NOT EXISTS idx_posts_page ON posts(page_id, id);
  CREATE INDEX IF NOT EXISTS idx_posts_shared ON posts(shared_id);
  CREATE TABLE IF NOT EXISTS post_likes (
    post_id    INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (post_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS post_comments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id    INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_comments_post ON post_comments(post_id, id);

  CREATE TABLE IF NOT EXISTS events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    starts_at  INTEGER NOT NULL,
    place      TEXT NOT NULL,
    details    TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_events_start ON events(starts_at);
  CREATE TABLE IF NOT EXISTS event_rsvps (
    event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status   TEXT NOT NULL,              -- 'going' | 'interested'
    PRIMARY KEY (event_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS listings (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    seller_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    price       INTEGER NOT NULL,        -- in pesewas (GH₵ 1 = 100)
    category    TEXT NOT NULL,
    condition   TEXT NOT NULL,
    location    TEXT NOT NULL,
    description TEXT,
    sold        INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_listings_created ON listings(created_at);
`);

const q = {
  user: sql.prepare('SELECT id, display_name, is_anon, avatar FROM users WHERE id = ?'),
  attachments: sql.prepare('SELECT name FROM attachments WHERE owner_type = ? AND owner_id = ? ORDER BY position'),
  addAttachment: sql.prepare('INSERT INTO attachments (name, owner_type, owner_id, position) VALUES (?, ?, ?, ?)'),
  deleteAttachments: sql.prepare('DELETE FROM attachments WHERE owner_type = ? AND owner_id = ?'),

  // feed
  addPost: sql.prepare('INSERT INTO posts (user_id, page_id, body, is_share, shared_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
  post: sql.prepare('SELECT * FROM posts WHERE id = ?'),
  deletePost: sql.prepare('DELETE FROM posts WHERE id = ?'),
  feedAll: sql.prepare('SELECT * FROM posts WHERE id < ? ORDER BY id DESC LIMIT ?'),
  feedUser: sql.prepare('SELECT * FROM posts WHERE user_id = ? AND page_id IS NULL AND id < ? ORDER BY id DESC LIMIT ?'),
  feedPage: sql.prepare('SELECT * FROM posts WHERE page_id = ? AND id < ? ORDER BY id DESC LIMIT ?'),
  likeCount: sql.prepare('SELECT COUNT(*) AS n FROM post_likes WHERE post_id = ?'),
  liked: sql.prepare('SELECT 1 FROM post_likes WHERE post_id = ? AND user_id = ?'),
  like: sql.prepare('INSERT OR IGNORE INTO post_likes (post_id, user_id, created_at) VALUES (?, ?, ?)'),
  unlike: sql.prepare('DELETE FROM post_likes WHERE post_id = ? AND user_id = ?'),
  likers: sql.prepare(`SELECT u.display_name FROM post_likes l JOIN users u ON u.id = l.user_id
    WHERE l.post_id = ? ORDER BY l.created_at DESC LIMIT 20`),
  commentCount: sql.prepare('SELECT COUNT(*) AS n FROM post_comments WHERE post_id = ?'),
  shareCount: sql.prepare('SELECT COUNT(*) AS n FROM posts WHERE shared_id = ?'),
  comments: sql.prepare('SELECT * FROM post_comments WHERE post_id = ? ORDER BY id'),
  recentComments: sql.prepare('SELECT * FROM (SELECT * FROM post_comments WHERE post_id = ? ORDER BY id DESC LIMIT 2) ORDER BY id'),
  addComment: sql.prepare('INSERT INTO post_comments (post_id, user_id, body, created_at) VALUES (?, ?, ?, ?)'),
  comment: sql.prepare('SELECT * FROM post_comments WHERE id = ?'),
  deleteComment: sql.prepare('DELETE FROM post_comments WHERE id = ?'),

  // pages
  addPage: sql.prepare('INSERT INTO pages (owner_id, name, category, about, created_at) VALUES (?, ?, ?, ?, ?)'),
  page: sql.prepare('SELECT * FROM pages WHERE id = ?'),
  pages: sql.prepare(`SELECT p.*, (SELECT COUNT(*) FROM page_follows f WHERE f.page_id = p.id) AS followers
    FROM pages p ORDER BY followers DESC, p.id DESC`),
  followerCount: sql.prepare('SELECT COUNT(*) AS n FROM page_follows WHERE page_id = ?'),
  following: sql.prepare('SELECT page_id FROM page_follows WHERE user_id = ?'),
  follow: sql.prepare('INSERT OR IGNORE INTO page_follows (page_id, user_id, created_at) VALUES (?, ?, ?)'),
  unfollow: sql.prepare('DELETE FROM page_follows WHERE page_id = ? AND user_id = ?'),
  deletePage: sql.prepare('DELETE FROM pages WHERE id = ?'),
  pagePostIds: sql.prepare('SELECT id FROM posts WHERE page_id = ?'),

  // events
  addEvent: sql.prepare('INSERT INTO events (creator_id, title, starts_at, place, details, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
  event: sql.prepare('SELECT * FROM events WHERE id = ?'),
  events: sql.prepare('SELECT * FROM events WHERE starts_at > ? ORDER BY starts_at LIMIT 200'),
  deleteEvent: sql.prepare('DELETE FROM events WHERE id = ?'),
  rsvpCounts: sql.prepare("SELECT SUM(status = 'going') AS going, SUM(status = 'interested') AS interested FROM event_rsvps WHERE event_id = ?"),
  myRsvp: sql.prepare('SELECT status FROM event_rsvps WHERE event_id = ? AND user_id = ?'),
  setRsvp: sql.prepare(`INSERT INTO event_rsvps (event_id, user_id, status) VALUES (?, ?, ?)
    ON CONFLICT (event_id, user_id) DO UPDATE SET status = excluded.status`),
  clearRsvp: sql.prepare('DELETE FROM event_rsvps WHERE event_id = ? AND user_id = ?'),

  // marketplace
  addListing: sql.prepare(`INSERT INTO listings (seller_id, title, price, category, condition, location, description, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  listing: sql.prepare('SELECT * FROM listings WHERE id = ?'),
  listings: sql.prepare('SELECT * FROM listings WHERE sold = 0 OR seller_id = ? ORDER BY id DESC LIMIT 300'),
  setSold: sql.prepare('UPDATE listings SET sold = ? WHERE id = ?'),
  deleteListing: sql.prepare('DELETE FROM listings WHERE id = ?'),
};

const LIMITS = { post: 5000, comment: 1000, pageName: 60, about: 500, title: 100, place: 120, details: 2000, description: 2000, photos: 4 };
const PAGE_CATEGORIES = ['Club or society', 'Department', 'Hall of residence', 'Business', 'Community', 'Sports team', 'Entertainment', 'Other'];
const LISTING_CATEGORIES = ['Books & stationery', 'Electronics', 'Phones', 'Clothing & shoes', 'Furniture', 'Room & hostel', 'Food', 'Services', 'Other'];
const CONDITIONS = ['New', 'Used - like new', 'Used - good', 'Used - fair'];
const FEED_PAGE = 10;
const NO_CURSOR = Number.MAX_SAFE_INTEGER;

const clean = (v, max) => (typeof v === 'string' ? v.trim().replace(/\r\n/g, '\n').slice(0, max) : '');
const oneLine = (v, max) => clean(v, max).replace(/\s+/g, ' ');
const userCard = (id) => {
  const u = q.user.get(id);
  return u ? { id: u.id, displayName: u.display_name, isAnon: !!u.is_anon, avatar: u.avatar ?? null } : { id, displayName: 'Deleted user', isAnon: false, avatar: null };
};
const photos = (type, id) => q.attachments.all(type, id).map((r) => r.name);
function attach(type, id, names) {
  names.forEach((name, i) => q.addAttachment.run(name, type, id, i));
}
function inTransaction(fn) {
  sql.exec('BEGIN');
  try { const out = fn(); sql.exec('COMMIT'); return out; } catch (err) { sql.exec('ROLLBACK'); throw err; }
}

// ---------- shaping rows for the browser ----------

function pageCard(page, viewerId) {
  if (!page) return null;
  return {
    id: page.id, name: page.name, category: page.category, about: page.about ?? '',
    ownerId: page.owner_id, followers: page.followers ?? q.followerCount.get(page.id).n,
    following: viewerId ? q.following.all(viewerId).some((r) => r.page_id === page.id) : false,
    createdAt: page.created_at,
  };
}
const commentOut = (c) => ({ id: c.id, postId: c.post_id, author: userCard(c.user_id), body: c.body, createdAt: c.created_at });

const stats = (id) => ({
  likes: q.likeCount.get(id).n, comments: q.commentCount.get(id).n, shares: q.shareCount.get(id).n,
  likers: q.likers.all(id).map((r) => r.display_name),
});

function postOut(row, viewerId, { nested = false } = {}) {
  const page = row.page_id ? q.page.get(row.page_id) : null;
  const out = {
    id: row.id, author: userCard(row.user_id), page: page ? { id: page.id, name: page.name } : null,
    body: row.body, images: photos('post', row.id), createdAt: row.created_at,
  };
  if (nested) return out; // the original inside a share: no counts or comments
  Object.assign(out, stats(row.id), {
    liked: !!q.liked.get(row.id, viewerId),
    recentComments: q.recentComments.all(row.id).map(commentOut),
    isShare: !!row.is_share,
    shared: null,
  });
  if (row.is_share) {
    const original = row.shared_id ? q.post.get(row.shared_id) : null;
    out.shared = original ? postOut(original, viewerId, { nested: true }) : { missing: true };
  }
  return out;
}

function eventOut(e, viewerId) {
  const c = q.rsvpCounts.get(e.id);
  return {
    id: e.id, creator: userCard(e.creator_id), title: e.title, startsAt: e.starts_at, place: e.place,
    details: e.details ?? '', image: photos('event', e.id)[0] ?? null,
    going: c.going ?? 0, interested: c.interested ?? 0, myStatus: q.myRsvp.get(e.id, viewerId)?.status ?? null,
  };
}

const listingOut = (l) => ({
  id: l.id, seller: userCard(l.seller_id), title: l.title, price: l.price, category: l.category,
  condition: l.condition, location: l.location, description: l.description ?? '', images: photos('listing', l.id),
  sold: !!l.sold, createdAt: l.created_at,
});

function deletePostAndShares(id) {
  q.deleteAttachments.run('post', id);
  q.deletePost.run(id); // likes and comments cascade; shares of it keep their text and show "unavailable"
}

// ---------- socket events ----------

// ctx: { io, me, ackFn, allowMessage, ownedUpload, IMAGE_EXTS }
export function registerSocial(socket, ctx) {
  const { io, me, ackFn, allowMessage, ownedUpload, IMAGE_EXTS } = ctx;
  const needsAccount = (reply, what) => {
    if (!me.is_anon) return false;
    // an anonymous identity can read and chat, but public posting is done as your real account
    reply({ error: me.owner_id ? `Switch off anonymous mode to ${what}.` : `Create an account to ${what}.`, needsAccount: true });
    return true;
  };
  const slowDown = (reply) => {
    if (allowMessage()) return false;
    reply({ error: 'Slow down a little.' });
    return true;
  };
  // Validates a list of uploaded photo names. Returns { names } or { error }.
  const checkPhotos = (list) => {
    const names = Array.isArray(list) ? [...new Set(list)] : [];
    if (names.length > LIMITS.photos) return { error: `You can add up to ${LIMITS.photos} photos.` };
    if (names.some((n) => !ownedUpload(n, me.id, IMAGE_EXTS))) return { error: 'A photo could not be found. Try adding it again.' };
    return { names };
  };
  const broadcastStats = (postId) => io.emit('post:stats', { id: postId, ...stats(postId) });

  // ----- feed -----

  // payload: { before?, userId?, pageId? } -> { posts, hasMore }
  socket.on('feed', (payload, ack) => {
    const reply = ackFn(ack);
    const before = Number.isInteger(payload?.before) && payload.before > 0 ? payload.before : NO_CURSOR;
    const userId = Number(payload?.userId);
    const pageId = Number(payload?.pageId);
    const rows = Number.isInteger(pageId) && pageId > 0 ? q.feedPage.all(pageId, before, FEED_PAGE + 1)
      : Number.isInteger(userId) && userId > 0 ? q.feedUser.all(userId, before, FEED_PAGE + 1)
        : q.feedAll.all(before, FEED_PAGE + 1);
    reply({ posts: rows.slice(0, FEED_PAGE).map((r) => postOut(r, me.id)), hasMore: rows.length > FEED_PAGE });
  });

  // payload: { body, images: [names], pageId? }
  socket.on('post:create', (payload, ack) => {
    const reply = ackFn(ack);
    if (needsAccount(reply, 'post')) return;
    const body = clean(payload?.body, LIMITS.post);
    const pics = checkPhotos(payload?.images);
    if (pics.error) return reply(pics);
    if (!body && !pics.names.length) return reply({ error: 'Write something or add a photo.' });
    let pageId = null;
    if (payload.pageId != null) {
      const page = q.page.get(Number(payload.pageId));
      if (!page || page.owner_id !== me.id) return reply({ error: 'You can only post as a page you manage.' });
      pageId = page.id;
    }
    if (slowDown(reply)) return;
    const id = inTransaction(() => {
      const postId = Number(q.addPost.run(me.id, pageId, body, 0, null, Date.now()).lastInsertRowid);
      attach('post', postId, pics.names);
      return postId;
    });
    const post = postOut(q.post.get(id), 0);
    io.emit('post:new', post);
    reply({ ok: true, post: { ...post, liked: false } });
  });

  // payload: { postId, body? }
  socket.on('post:share', (payload, ack) => {
    const reply = ackFn(ack);
    if (needsAccount(reply, 'share posts')) return;
    let original = q.post.get(Number(payload?.postId));
    if (original?.is_share && original.shared_id) original = q.post.get(original.shared_id); // share the original, not the share
    if (!original) return reply({ error: 'That post is no longer available.' });
    const body = clean(payload.body, LIMITS.post);
    if (slowDown(reply)) return;
    const id = Number(q.addPost.run(me.id, null, body, 1, original.id, Date.now()).lastInsertRowid);
    io.emit('post:new', postOut(q.post.get(id), 0));
    broadcastStats(original.id);
    reply({ ok: true });
  });

  socket.on('post:delete', (id, ack) => {
    const reply = ackFn(ack);
    const post = q.post.get(Number(id));
    if (!post || post.user_id !== me.id) return reply({ error: 'You can only delete your own posts.' });
    deletePostAndShares(post.id);
    io.emit('post:deleted', { id: post.id });
    if (post.shared_id) broadcastStats(post.shared_id);
    reply({ ok: true });
  });

  // payload: { postId, liked }
  socket.on('post:like', (payload, ack) => {
    const reply = ackFn(ack);
    const post = q.post.get(Number(payload?.postId));
    if (!post) return reply({ error: 'That post is no longer available.' });
    if (slowDown(reply)) return;
    if (payload.liked) q.like.run(post.id, me.id, Date.now());
    else q.unlike.run(post.id, me.id);
    broadcastStats(post.id);
    reply({ ok: true, liked: !!payload.liked });
  });

  socket.on('post:comments', (postId, ack) => {
    const reply = ackFn(ack);
    const post = q.post.get(Number(postId));
    if (!post) return reply({ error: 'That post is no longer available.' });
    reply({ comments: q.comments.all(post.id).map(commentOut) });
  });

  // payload: { postId, body }
  socket.on('comment:add', (payload, ack) => {
    const reply = ackFn(ack);
    if (needsAccount(reply, 'comment')) return;
    const post = q.post.get(Number(payload?.postId));
    if (!post) return reply({ error: 'That post is no longer available.' });
    const body = clean(payload.body, LIMITS.comment);
    if (!body) return reply({ error: 'Write a comment first.' });
    if (slowDown(reply)) return;
    const id = Number(q.addComment.run(post.id, me.id, body, Date.now()).lastInsertRowid);
    io.emit('comment:new', commentOut(q.comment.get(id)));
    broadcastStats(post.id);
    reply({ ok: true });
  });

  // You can delete your own comments, and any comment on your own post.
  socket.on('comment:delete', (id, ack) => {
    const reply = ackFn(ack);
    const c = q.comment.get(Number(id));
    const post = c && q.post.get(c.post_id);
    if (!c || (c.user_id !== me.id && post?.user_id !== me.id)) return reply({ error: 'You can’t delete that comment.' });
    q.deleteComment.run(c.id);
    io.emit('comment:deleted', { id: c.id, postId: c.post_id });
    broadcastStats(c.post_id);
    reply({ ok: true });
  });

  // ----- pages -----

  socket.on('pages', (_, ack) => {
    const following = new Set(q.following.all(me.id).map((r) => r.page_id));
    ackFn(ack)({
      pages: q.pages.all().map((p) => ({ ...pageCard(p, 0), following: following.has(p.id) })),
      categories: PAGE_CATEGORIES,
    });
  });

  socket.on('page:get', (id, ack) => {
    const page = q.page.get(Number(id));
    ackFn(ack)(page ? { page: pageCard(page, me.id) } : { error: 'Page not found.' });
  });

  // payload: { name, category, about }
  socket.on('page:create', (payload, ack) => {
    const reply = ackFn(ack);
    if (needsAccount(reply, 'create a page')) return;
    const name = oneLine(payload?.name, LIMITS.pageName);
    const category = PAGE_CATEGORIES.includes(payload?.category) ? payload.category : null;
    const about = clean(payload?.about, LIMITS.about);
    if (name.length < 2) return reply({ error: 'Give your page a name (at least 2 characters).' });
    if (!category) return reply({ error: 'Pick a category.' });
    if (slowDown(reply)) return;
    const id = Number(q.addPage.run(me.id, name, category, about || null, Date.now()).lastInsertRowid);
    q.follow.run(id, me.id, Date.now()); // you follow your own page
    io.emit('pages:changed');
    reply({ ok: true, page: pageCard(q.page.get(id), me.id) });
  });

  // payload: { pageId, following }
  socket.on('page:follow', (payload, ack) => {
    const reply = ackFn(ack);
    const page = q.page.get(Number(payload?.pageId));
    if (!page) return reply({ error: 'Page not found.' });
    if (payload.following) q.follow.run(page.id, me.id, Date.now());
    else q.unfollow.run(page.id, me.id);
    io.emit('pages:changed');
    reply({ ok: true, page: pageCard(page, me.id) });
  });

  socket.on('page:delete', (id, ack) => {
    const reply = ackFn(ack);
    const page = q.page.get(Number(id));
    if (!page || page.owner_id !== me.id) return reply({ error: 'Only the person who created a page can delete it.' });
    const postIds = q.pagePostIds.all(page.id).map((r) => r.id);
    inTransaction(() => {
      for (const pid of postIds) q.deleteAttachments.run('post', pid);
      q.deletePage.run(page.id); // its posts cascade
    });
    for (const pid of postIds) io.emit('post:deleted', { id: pid });
    io.emit('pages:changed');
    reply({ ok: true });
  });

  // ----- events -----

  // Upcoming events, plus ones that started in the last 12 hours.
  socket.on('events', (_, ack) => {
    ackFn(ack)({ events: q.events.all(Date.now() - 12 * 3600 * 1000).map((e) => eventOut(e, me.id)) });
  });

  // payload: { title, startsAt (ms), place, details, image? }
  socket.on('event:create', (payload, ack) => {
    const reply = ackFn(ack);
    if (needsAccount(reply, 'create an event')) return;
    const title = oneLine(payload?.title, LIMITS.title);
    const place = oneLine(payload?.place, LIMITS.place);
    const details = clean(payload?.details, LIMITS.details);
    const startsAt = Number(payload?.startsAt);
    if (title.length < 3) return reply({ error: 'Give the event a title.' });
    if (!place) return reply({ error: 'Say where the event is.' });
    if (!Number.isFinite(startsAt) || startsAt < Date.now() - 60 * 1000) return reply({ error: 'Pick a date and time in the future.' });
    if (startsAt > Date.now() + 2 * 365 * 24 * 3600 * 1000) return reply({ error: 'Events can be up to 2 years ahead.' });
    const pics = checkPhotos(payload?.image ? [payload.image] : []);
    if (pics.error) return reply(pics);
    if (slowDown(reply)) return;
    const id = inTransaction(() => {
      const eventId = Number(q.addEvent.run(me.id, title, Math.round(startsAt), place, details || null, Date.now()).lastInsertRowid);
      attach('event', eventId, pics.names);
      q.setRsvp.run(eventId, me.id, 'going'); // the host is going
      return eventId;
    });
    io.emit('events:changed');
    reply({ ok: true, event: eventOut(q.event.get(id), me.id) });
  });

  // payload: { eventId, status: 'going' | 'interested' | null }
  socket.on('event:rsvp', (payload, ack) => {
    const reply = ackFn(ack);
    const event = q.event.get(Number(payload?.eventId));
    if (!event) return reply({ error: 'Event not found.' });
    const status = ['going', 'interested'].includes(payload.status) ? payload.status : null;
    if (status) q.setRsvp.run(event.id, me.id, status);
    else q.clearRsvp.run(event.id, me.id);
    io.emit('events:changed');
    reply({ ok: true, event: eventOut(event, me.id) });
  });

  socket.on('event:delete', (id, ack) => {
    const reply = ackFn(ack);
    const event = q.event.get(Number(id));
    if (!event || event.creator_id !== me.id) return reply({ error: 'Only the host can cancel an event.' });
    q.deleteAttachments.run('event', event.id);
    q.deleteEvent.run(event.id);
    io.emit('events:changed');
    reply({ ok: true });
  });

  // ----- marketplace -----

  socket.on('listings', (_, ack) => {
    ackFn(ack)({
      listings: q.listings.all(me.id).map(listingOut),
      categories: LISTING_CATEGORIES, conditions: CONDITIONS,
    });
  });

  // payload: { title, price (GH₵, number), category, condition, location, description, images }
  socket.on('listing:create', (payload, ack) => {
    const reply = ackFn(ack);
    if (needsAccount(reply, 'sell on Marketplace')) return;
    const title = oneLine(payload?.title, LIMITS.title);
    const price = Math.round(Number(payload?.price) * 100);
    const category = LISTING_CATEGORIES.includes(payload?.category) ? payload.category : null;
    const condition = CONDITIONS.includes(payload?.condition) ? payload.condition : null;
    const location = oneLine(payload?.location, LIMITS.place);
    const description = clean(payload?.description, LIMITS.description);
    if (title.length < 3) return reply({ error: 'Give your listing a title.' });
    if (!Number.isFinite(price) || price < 0 || price > 1e9) return reply({ error: 'Enter a price between GH₵ 0 and GH₵ 10,000,000.' });
    if (!category) return reply({ error: 'Pick a category.' });
    if (!condition) return reply({ error: 'Pick the condition.' });
    if (!location) return reply({ error: 'Say where the buyer can pick it up.' });
    const pics = checkPhotos(payload?.images);
    if (pics.error) return reply(pics);
    if (!pics.names.length) return reply({ error: 'Add at least one photo.' });
    if (slowDown(reply)) return;
    const id = inTransaction(() => {
      const listingId = Number(q.addListing.run(me.id, title, price, category, condition, location, description || null, Date.now()).lastInsertRowid);
      attach('listing', listingId, pics.names);
      return listingId;
    });
    io.emit('listings:changed');
    reply({ ok: true, listing: listingOut(q.listing.get(id)) });
  });

  // payload: { listingId, sold }
  socket.on('listing:sold', (payload, ack) => {
    const reply = ackFn(ack);
    const l = q.listing.get(Number(payload?.listingId));
    if (!l || l.seller_id !== me.id) return reply({ error: 'Only the seller can change this listing.' });
    q.setSold.run(payload.sold ? 1 : 0, l.id);
    io.emit('listings:changed');
    reply({ ok: true, listing: listingOut(q.listing.get(l.id)) });
  });

  socket.on('listing:delete', (id, ack) => {
    const reply = ackFn(ack);
    const l = q.listing.get(Number(id));
    if (!l || l.seller_id !== me.id) return reply({ error: 'Only the seller can delete this listing.' });
    q.deleteAttachments.run('listing', l.id);
    q.deleteListing.run(l.id);
    io.emit('listings:changed');
    reply({ ok: true });
  });
}
