# Putting TextUG online for free (Oracle Cloud + GitHub)

> **Just want a quick test run?** Use GitHub Codespaces. On your repository page, click **Code → Codespaces → Create codespace on main**. TextUG installs and starts by itself (the `.devcontainer/` folder tells it how). In the **Ports** tab, right-click port 3000, choose **Port Visibility → Public** and share the link. It's free for about 60 hours a month and stops when idle, and test data is lost if the codespace is deleted. Use the Oracle setup below to keep the site online all the time.

You get a small Linux server from Oracle's **Always Free** tier. It runs TextUG 24/7, keeps everyone's accounts, messages and photos, and gets free HTTPS. Your code lives on GitHub. When you change something, you upload it to GitHub and run one command on the server.

It takes about 45 minutes the first time. You need:

- your TextUG code on GitHub
- a free Oracle Cloud account (it asks for a card to check who you are, but Always Free resources are never charged)
- a free DuckDNS address, for example `textug.duckdns.org`

---

## 1. Check your GitHub repository

1. Open your repository on github.com. `server.js`, `package.json`, `views/`, `public/` and `deploy/` must be at the **top level**, not inside another folder.
2. Make sure **`data/` and `node_modules/` are NOT uploaded.** `data/` holds your local database: accounts, password hashes and messages. If it's there, open it on GitHub, delete the folder and commit.
3. Upload the files that are new since your last upload: the **`deploy/`** folder, **`DEPLOY.md`**, **`.gitattributes`**, **`.gitignore`**, **`server.js`**, **`anon.js`** and everything under **`public/`** and **`views/`**. The simplest way is **Add file → Upload files**, then drag the files in.
4. Keep the repository **Public** for the simplest setup. Your secrets (the Paystack key) never go on GitHub; they only live on the server.

## 2. Create the free server on Oracle Cloud

1. Sign up at <https://www.oracle.com/cloud/free/>. Choose a **Home Region** close to Ghana, such as *UK South (London)* or *South Africa (Johannesburg)*. You can't change it later.
2. In the Oracle console, open **☰ → Compute → Instances → Create instance**.
3. **Name:** `textug`.
4. **Image:** click *Change image* and pick **Canonical Ubuntu 24.04**.
5. **Shape:** click *Change shape* and pick one marked **Always Free-eligible**:
   - *Ampere* → **VM.Standard.A1.Flex** with 1 OCPU and 6 GB memory (faster), or
   - *AMD* → **VM.Standard.E2.1.Micro** (always available).

   If you get "Out of capacity" for Ampere, use the AMD one.
6. **Networking:** keep "Create new virtual cloud network" and make sure **Assign a public IPv4 address** is on.
7. **SSH keys:** choose **Generate a key pair for me** and click **Save private key**. Keep this file safe; it's your only way into the server.
8. Click **Create**. When it shows *Running*, copy the **Public IP address** (for example `141.147.10.20`).

## 3. Open the web ports in Oracle

1. On the instance page, click the **Subnet** link, then the **Default Security List**.
2. Click **Add Ingress Rules** and add two rules:

   | Source CIDR | IP Protocol | Destination Port |
   |---|---|---|
   | `0.0.0.0/0` | TCP | `80` |
   | `0.0.0.0/0` | TCP | `443` |

The setup script opens the same ports inside the server itself.

## 4. Get a free web address (DuckDNS)

1. Go to <https://www.duckdns.org> and sign in, for example with GitHub or Google.
2. Type a name (e.g. `textug`) and click **add domain**.
3. In the **current ip** box, paste your server's Public IP and click **update ip**.

Your address is now `textug.duckdns.org`. Use your own name everywhere this guide says `textug.duckdns.org`.

## 5. Log in to the server

On your Windows computer, open **PowerShell** and run the following. Replace the path with where you saved the key and the IP with yours:

```powershell
ssh -i "$HOME\Downloads\ssh-key-2026-11-28.key" ubuntu@141.147.10.20
```

Type `yes` the first time. If it complains the key is **"unprotected"**, fix its permissions once and try again:

```powershell
$key = "$HOME\Downloads\ssh-key-2026-11-28.key"
icacls $key /inheritance:r
icacls $key /grant:r "$($env:USERNAME):R"
```

You're in when the prompt looks like `ubuntu@textug:~$`.

## 6. Install TextUG (one command)

Paste this on the server. Use **your** GitHub repository address and **your** DuckDNS address:

```bash
sudo apt-get update -y && sudo apt-get install -y git
git clone https://github.com/YOUR-NAME/YOUR-REPO.git textug-src
bash textug-src/deploy/setup.sh https://github.com/YOUR-NAME/YOUR-REPO.git textug.duckdns.org
```

It installs everything and finishes with **"TextUG is running. Open https://textug.duckdns.org"**. Open that address in your browser. The very first visit can take up to a minute while the free HTTPS certificate is created.

What the script sets up:

- **The app** in `/opt/textug`, running as a background service that starts on boot and restarts itself if it stops.
- **Your data** (database and uploaded photos) in `/var/lib/textug/data`, separate from the code, so updates never touch it.
- **A database backup every night** in `/var/lib/textug/backups`. The newest 14 are kept.
- **Free HTTPS** through Caddy, which renews the certificate automatically.

## 7. Turn on payments (when you're ready)

```bash
sudo nano /etc/textug.env
```

Put your Paystack secret key after `PAYSTACK_SECRET_KEY=`. Save with **Ctrl+O, Enter**, exit with **Ctrl+X**, then run:

```bash
sudo systemctl restart textug
```

In the Paystack dashboard (**Settings → API Keys & Webhooks**), set the **Webhook URL** to `https://textug.duckdns.org/api/paystack/webhook`.

## Updating the site later

1. Upload your changed files to GitHub.
2. Log in to the server (step 5) and run:

```bash
bash /opt/textug/deploy/update.sh
```

It backs up the database, pulls the new code and restarts. Accounts, messages and photos are kept.

## If something goes wrong

| Problem | What to do |
|---|---|
| The site doesn't load at all | Check the two ingress rules (step 3), and that DuckDNS shows the right IP (step 4). |
| "TextUG didn't start" | Run `sudo journalctl -u textug -n 50` to see the error. |
| A certificate or HTTPS error | Run `sudo journalctl -u caddy -n 50`. It usually means DuckDNS isn't pointing at the server yet. Wait a few minutes and run `sudo systemctl restart caddy`. |
| `git clone` asks for a password | The repository is private. Make it public, or use a GitHub personal access token as the password. |
| See whether it's running | Run `systemctl status textug`. |

### Restoring a backup

```bash
sudo systemctl stop textug
ls /var/lib/textug/backups                       # pick one
sudo -u textug cp /var/lib/textug/backups/textug-2026-11-28T02-30-00-000.db /var/lib/textug/data/textug.db
sudo rm -f /var/lib/textug/data/textug.db-wal /var/lib/textug/data/textug.db-shm
sudo systemctl start textug
```

### Keeping it free

Always Free resources cost nothing. Oracle may **reclaim instances that sit almost completely idle for a week**, so having real users helps. Upgrading the account to *Pay As You Go* removes that rule, and you're still never charged while you stay within the Always Free limits. Back up `/var/lib/textug` now and then, for example with `scp`, so you always have a copy of your users' data.
