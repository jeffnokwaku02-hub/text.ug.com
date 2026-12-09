# TextUG

A real-time texting web app: public rooms, direct messages, accounts, and an anonymous mode.

## Run it

```
npm install
npm start
```

Then open http://localhost:3000. Use `npm run dev` to restart automatically when you change files. Set `PORT` to use a different port.

Requires Node.js 22.13 or newer, because it uses the built-in `node:sqlite`.

## Features

- **Home feed** (the first page after signing in): post text and up to 4 photos, like, comment and share. Click anyone's name to see their posts. A shortcut menu sits on the left and Contacts on the right. Anonymous visitors can read and like but need an account to post or comment.
- **Marketplace**: list items for sale with photos, a price in GH₵, category, condition and pickup place. Browse and search, message the seller, and mark items as sold.
- **Pages**: public pages for clubs, departments, halls or businesses. Follow them, and post as a page you created.
- **Events**: create events with a date, place and cover photo, and mark yourself Going or Interested.
- **Sign up / Sign in**: username, optional display name, and a password (stored as a salted scrypt hash). Opening the site always shows the login page first, and closing the browser signs you out, because the session uses a browser-session httpOnly cookie. After you log in, browsers that support it (like Chrome with Google Password Manager) offer to save your password. Next time, the login page shows the browser's account picker, so you pick your saved account to log in, or Chrome logs you in by itself if its "Auto sign-in" setting is on. After you log out, it always asks first.
- **Anonymous mode (paid)**: from the profile menu, an account can switch to a random identity like "Swift Otter #4821". Others never see the real name, photo or username, and anonymous messages are never linked to the account. It's free for 7 days from the first time you turn it on, then GH₵ 10 for 30 days through Paystack (Mobile Money or card). When access runs out, you're switched back to your account automatically. Posting, Pages, Events, Marketplace and friends always use the real account.
- **Anon Call**: the 🕶️ tab pairs you with a random person for an audio or video call. It's only for people in anonymous mode, so each person sees only the other's anonymous name. **Next** skips to someone new, and **Report** skips and opens a report. You're never paired with your own account or with someone either of you blocked, and you aren't paired again with someone you just skipped for 20 seconds. If a TURN server is set in `ICE_SERVERS`, these calls go through it, so strangers can't see each other's IP address.
- **Group chats**: private groups. Anyone in a group can add people or rename it. The admin (whoever created it) can remove people, and if the admin leaves, the longest-standing member takes over.
- **Rooms**: public channels. `#general`, `#random` and `#help` exist by default, and anyone can create more.
- **Direct messages**: click anyone in the People list.
- **Friends page**: All friends, Friend requests, Sent requests and People you may know. Only real accounts can add friends.
- **Images, voice notes and emoji** in any chat.
- **Reactions, editing and deleting** your own messages, and **read receipts** in DMs and groups.
- **Reply to a message**: hover a message and click the reply arrow (or use the ⋯ menu). The reply shows a quote you can click to jump to the original.
- **Full history**: chats load the newest 50 messages, and scrolling up loads older ones.
- **Notifications**: a sound, plus a desktop notification when the tab is in the background, for DMs, groups, @mentions in rooms, and incoming calls. Turn them on from the banner in the chat list or the profile menu.
- **Block and report**: from a DM's ⋯ menu or any message's ⋯ menu. Blocking stops DMs, calls and friend requests both ways, and hides that person's messages in rooms and groups. Manage blocked people from the profile menu. Reports are saved in the `reports` table and printed in the server log.
- **Pop-up chat windows** on desktop, with minimized chat heads.
- **Stories**: photo or text posts that disappear after 24 hours, with view counts.
- Facebook-style layout: a top bar with Chats / Friends / Stories tabs, a chat list, and a contacts rail. It also has live delivery, typing indicators, online status, unread badges, dark mode and a mobile layout.

## Calls

There are 1-on-1 calls in DMs and group calls in group chats. Group calls allow up to 8 people, and every browser connects to every other one, so large groups use a lot of bandwidth. Calls use WebRTC, so audio and video go directly between the two browsers. The server only passes along the connection setup.

- **Same computer or same Wi-Fi:** calls work with no setup.
- **Different networks (across the internet):** set the `ICE_SERVERS` environment variable to the STUN/TURN servers you want to use, for example `ICE_SERVERS='[{"urls":"stun:stun.example.org:3478"}]'`. A TURN server is needed for some strict networks.
- **Secure connection:** browsers only allow the camera and microphone on `https` or `localhost`.

## Structure

| Path | Purpose |
|---|---|
| `server.js` | Express routes for the auth API and pages, plus Socket.IO chat events |
| `db.js` | SQLite schema and queries (`data/textug.db`, created automatically) |
| `social.js` | Feed, Pages, Events and Marketplace: their tables and Socket.IO events |
| `views/` | Login and chat pages, served only to the right users |
| `public/` | CSS and browser JS |

## Payments (Paystack)

Anonymous mode is paid for through [Paystack](https://paystack.com). Payments stay switched off until you set:

| Variable | What it is |
|---|---|
| `PAYSTACK_SECRET_KEY` | Your secret key from the Paystack dashboard (Settings → API Keys). Use the `sk_test_…` key while testing. |
| `APP_URL` | Optional. The public address of the app, e.g. `https://textug.example.com`. Paystack sends buyers back to `APP_URL/api/anon/paystack/callback`. If you don't set it, the address the browser used is taken instead. |

In the Paystack dashboard, set the **Webhook URL** to `https://<your domain>/api/paystack/webhook`. That way a payment is recorded even if the buyer closes the page before coming back. Paystack can't reach `localhost`, so locally the return page is what confirms payments.

Payments are recorded in the `payments` table, and each account's trial and paid-until date in `anon_access`. An anonymous identity is a user row whose `owner_id` points at the real account. Reports about an anonymous user can be traced to the account that way.

## Putting it online for free

See **[DEPLOY.md](DEPLOY.md)**: an Oracle Cloud Always Free server that pulls the code from GitHub, with free HTTPS, auto-start and nightly backups. The scripts are in [deploy/](deploy/).

## Going to production

Set `NODE_ENV=production` so cookies are marked `Secure`, and serve it over HTTPS (for example behind nginx or on a host like Render or Railway).
