# TextUG

A real-time texting web app for campus: public rooms, direct messages, groups, calls, a news feed, Marketplace, Pages, Events, Stories and a paid anonymous mode.

It's a monorepo built for **Vercel**, with **Neon** (Postgres) for data, **Ably** for live updates and **Vercel Blob** for photos and voice notes. To put it online, see **[DEPLOY.md](DEPLOY.md)**.

## Run it on your computer

```
npm install
npm run dev
```

Then open http://localhost:3000. You don't need any accounts or keys for this. Without them, the app keeps its database in `apps/web/data/pglite` (a local Postgres), keeps uploads in `apps/web/data/uploads`, and sends live updates itself. Requires Node.js 22 or newer.

To try the real services from your computer, put the same variables you use on Vercel (see DEPLOY.md) in `apps/web/.env`.

## Structure

| Path | Purpose |
|---|---|
| `apps/web/` | The Vercel project (set it as the **Root Directory** on Vercel) |
| `apps/web/public/` | CSS, browser JavaScript and icons, served by Vercel's CDN |
| `apps/web/views/` | The login and chat pages, served only to the right people |
| `apps/web/api/index.js` | The single Vercel function that runs the server |
| `apps/web/vercel.json` | Routes, the daily cleanup job and function settings |
| `apps/web/dev.js` | Runs everything locally (`npm run dev`) |
| `packages/core/` | All server logic, shared by the Vercel function and the local server |
| `packages/core/src/app.js` | Pages and API routes (accounts, uploads, payments, connect, actions) |
| `packages/core/src/handlers/` | Every chat, social and call action (`chat.js`, `social.js`, `calls.js`) |
| `packages/core/src/schema.js` | The Postgres tables |
| `packages/core/src/realtime.js` | Live updates: Ably, or the built-in local stream |

### How live updates work

Vercel runs code in short-lived functions, so there's no always-on Socket.IO server.

- When a tab opens, it calls `POST /api/connect`, which returns everything the page needs and a tab id.
- Each action (sending a message, reacting, calling…) is a `POST /api/rpc`.
- The server sends updates back through Ably. Each tab listens on a channel everyone shares and on its own `user:<id>` channel.
- Ably's presence feature shows who's online.
- `public/js/realtime.js` wraps all of this in the same `socket.emit` / `socket.on` interface the page code was written for.
- Calls, group calls and the Anon Call queue are stored in Postgres. When someone closes a tab, the call ends.

## Features

- **Home feed** (the first page after signing in): post text and up to 4 photos, like, comment and share. Click anyone's name to see their posts. A shortcut menu sits on the left and Contacts on the right. Anonymous visitors can read and like but need an account to post or comment.
- **Marketplace**: list items for sale with photos, a price in GH₵, category, condition and pickup place. Browse and search, message the seller, and mark items as sold.
- **Pages**: public pages for clubs, departments, halls or businesses. Follow them, and post as a page you created.
- **Events**: create events with a date, place and cover photo, and mark yourself Going or Interested.
- **Sign up / Sign in**: username, optional display name, and a password (stored as a salted scrypt hash). Opening the site always shows the login page first, and closing the browser signs you out. After you log in, browsers that support it (like Chrome with Google Password Manager) offer to save your password. Next time, the login page shows the browser's account picker. Pick your saved account to log in, or Chrome logs you in by itself if its "Auto sign-in" setting is on. After you log out, it always asks first.
- **Anonymous mode (paid)**: tick **Log in anonymously** on the login page, or use the profile menu, to switch to a random identity like "Swift Otter #4821". Others never see the real name, photo or username. It's free for 7 days from the first time you turn it on, then GH₵ 10 for 30 days through Paystack (Mobile Money or card). When access runs out, you're switched back to your account automatically. Posting, Pages, Events, Marketplace and friends always use the real account.
- **Anon Call**: the 🕶️ tab pairs you with a random person for an audio or video call. It's only for people in anonymous mode, so each person sees only the other's anonymous name. **Next** skips to someone new, and **Report** skips and opens a report. You're never paired with your own account or with someone either of you blocked, and you aren't paired again with someone you just skipped for 20 seconds. If a TURN server is set in `ICE_SERVERS`, these calls go through it, so strangers can't see each other's IP address.
- **Group chats**: private groups. Anyone in a group can add people or rename it. The admin (whoever created it) can remove people, and if the admin leaves, the longest-standing member takes over.
- **Rooms**: public channels. `#general`, `#random` and `#help` exist by default, and anyone can create more.
- **Direct messages**: click anyone in the People list.
- **Friends page**: All friends, Friend requests, Sent requests and People you may know. Only real accounts can add friends.
- **Images, voice notes and emoji** in any chat. Photos over 4 MB are resized in the browser before uploading.
- **Reactions, editing and deleting** your own messages, and **read receipts** in DMs and groups.
- **Reply to a message**: hover a message and click the reply arrow (or use the ⋯ menu).
- **Full history**: chats load the newest 50 messages, and scrolling up loads older ones.
- **Notifications**: a sound, plus a desktop notification when the tab is in the background, for DMs, groups, @mentions in rooms, and incoming calls.
- **Block and report**: blocking stops DMs, calls and friend requests both ways, and hides that person's messages in rooms and groups. Reports are saved in the `reports` table and printed in the function log.
- **Pop-up chat windows** on desktop, with minimized chat heads.
- **Stories**: photo or text posts that disappear after 24 hours, with view counts.
- **Calls**: 1-on-1 audio and video calls in DMs, and group calls of up to 8 people.

## Calls

Audio and video go directly between browsers (WebRTC). The server only passes along the connection setup.

- **Same Wi-Fi:** calls work with no setup.
- **Different networks:** set `ICE_SERVERS` to the STUN/TURN servers to use, for example `[{"urls":"stun:stun.l.google.com:19302"}]`. Some strict networks (like many mobile networks) need a TURN server. Services such as Metered or Twilio offer free or cheap TURN.
- Browsers only allow the camera and microphone on `https` or `localhost`. Vercel is always https.

## Payments (Paystack)

Anonymous mode is paid for through Paystack. Payments stay off until you set `PAYSTACK_SECRET_KEY` (use the `sk_test_…` key while testing). In the Paystack dashboard, set the **Webhook URL** to `https://<your-site>/api/paystack/webhook`. Payments are recorded in the `payments` table, and each account's trial and paid-until date in `anon_access`.
