# Putting TextUG online (Vercel + Neon + Ably)

Everything here has a free tier. You'll end up with an address like `https://textug.vercel.app`.

| Service | What it does for TextUG | Set up in |
|---|---|---|
| **Vercel** | Hosts the pages and runs the server code | vercel.com |
| **Neon** | The database: accounts, messages, posts | Vercel → Storage |
| **Vercel Blob** | Stores photos and voice notes | Vercel → Storage |
| **Ably** | Delivers messages, typing, online status and call setup instantly | ably.com |

It takes about 20 minutes the first time.

---

## 1. Put the code on GitHub

Upload the whole `textug` folder to a GitHub repository. **Leave out** `node_modules`, `data` and any `.env` file. `data` folders hold your local database and uploads.

If you upload on github.com (**Add file → Upload files**), drag in the folders `apps`, `packages` and `.devcontainer`, plus `package.json`, `package-lock.json`, `README.md`, `DEPLOY.md`, `.gitignore` and `.gitattributes`.

## 2. Create the Vercel project

1. Sign in at <https://vercel.com> with your GitHub account.
2. Click **Add New… → Project** and **Import** your TextUG repository.
3. **Root Directory:** click *Edit* and choose **`apps/web`**. This step is important.
4. **Framework Preset:** *Other*. Leave the build and output settings empty.
5. Click **Deploy**. The site shows errors until the next steps connect the services. That's expected.

## 3. Add the database (Neon)

1. In your Vercel project, open the **Storage** tab → **Create Database** → **Neon** (Serverless Postgres).
2. Pick a region near your users (for example *Europe (Frankfurt)* or *London*) and the free plan, then **Connect** it to the project.

This adds `DATABASE_URL` to the project's environment variables. TextUG creates its tables by itself on first use.

## 4. Add file storage (Vercel Blob)

1. **Storage** tab → **Create Database** → **Blob** → create it and **Connect** it to the project.

This adds `BLOB_READ_WRITE_TOKEN`.

## 5. Add live updates (Ably)

1. Sign up for free at <https://ably.com> and create an app (any name, for example `textug`).
2. In the app, open **API Keys** and copy the **Root** key. It looks like `abc123.xyz:SECRET…`.
3. In Vercel: **Settings → Environment Variables**, add `ABLY_API_KEY` with that key.

## 6. Two more settings

In **Settings → Environment Variables**, add:

| Name | Value |
|---|---|
| `CRON_SECRET` | Any long random text, for example 40 random letters and numbers. It protects the nightly cleanup job. |
| `ICE_SERVERS` | `[{"urls":"stun:stun.l.google.com:19302"}]`. This helps calls connect across different networks. For strict mobile networks, add a TURN server here as well. |

Optional, for payments:

| Name | Value |
|---|---|
| `PAYSTACK_SECRET_KEY` | Your Paystack secret key (`sk_test_…` while testing) |
| `APP_URL` | Your site's address, for example `https://textug.vercel.app` |

## 7. Deploy again and check

1. Open the **Deployments** tab, click ⋯ on the latest one, then **Redeploy**. New settings only apply to new deployments.
2. Open `https://<your-site>/api/health`. You should see:

   ```json
   {"ok":true,"database":"neon","realtime":"ably","storage":"blob"}
   ```

   If something says `pglite` or `local`, that service's variable is missing. Add it and redeploy.
3. Open `https://<your-site>`, create two accounts in two different browsers (or one normal and one private window), and send a message between them.

If you use Paystack, set the **Webhook URL** in the Paystack dashboard to `https://<your-site>/api/paystack/webhook`.

## Updating the site

Upload your changed files to GitHub. Vercel deploys every change to the main branch automatically.

You can also deploy straight from your computer without GitHub. Run `npx vercel` inside the `textug` folder, log in when asked, and choose `apps/web` as the root directory.

## If something goes wrong

| Problem | What to do |
|---|---|
| A page says "Something went wrong" | Vercel → your project → **Logs** shows the error. |
| Messages only appear after refreshing | `ABLY_API_KEY` is missing or wrong. Check `/api/health`. |
| Photos don't upload | Blob isn't connected. Check `/api/health`. |
| "Reconnecting…" stays on screen | Usually Ably. Open `/api/health`: `realtimeStatus` shows Ably's own error. Check that the key is the Root key, or one with *publish*, *subscribe* and *presence*. |
| Ably error 40168 ("not compatible with your account, which uses MAU pricing") | Newer Ably accounts only accept `@ably/pubsub-server` (server) and `@ably/pubsub-device` (browser). TextUG uses both; don't switch back to the old `ably` package. |
| Calls ring but never connect | The two people are on different networks. Add a TURN server to `ICE_SERVERS`. |

## Good to know

- **Free-tier limits:** each service's free tier has limits on storage, messages and requests. They're plenty for testing and a small group of users. Each dashboard shows how much you've used.
- **Nightly cleanup:** a Vercel Cron job (`/api/cron/cleanup`, 03:00 UTC daily) removes expired sessions and stories and deletes files nobody uses.
- **Photo addresses:** photos and voice notes are stored with long random addresses. The app only gives a file's address to people allowed to see it, but anyone who is given that address can open it.
- **Database backups:** the Neon dashboard has point-in-time restore, and you can create a branch as a backup before big changes.
