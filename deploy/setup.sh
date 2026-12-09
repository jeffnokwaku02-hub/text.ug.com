#!/usr/bin/env bash
# One-time setup of TextUG on a fresh Ubuntu server (e.g. Oracle Cloud Always Free).
#
#   bash setup.sh <github-repo-url> <your-domain>
#   bash setup.sh https://github.com/yourname/textug.git textug.duckdns.org
#
# Installs Node.js 22 and Caddy (free automatic HTTPS), copies the app to /opt/textug, keeps the
# database and uploads in /var/lib/textug/data, starts TextUG on boot and restarts it if it stops,
# and backs the database up every night. Safe to run again.
set -euo pipefail

REPO="${1:-}"
DOMAIN="${2:-}"
if [[ -z "$REPO" || -z "$DOMAIN" ]]; then
  echo "Usage: bash setup.sh <github-repo-url> <your-domain>"
  exit 1
fi

APP_DIR=/opt/textug
DATA_DIR=/var/lib/textug/data
ENV_FILE=/etc/textug.env
export DEBIAN_FRONTEND=noninteractive

echo "==> Installing system packages"
sudo apt-get update -y
sudo apt-get install -y git curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https

if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]]; then
  echo "==> Installing Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
echo "    Node $(node --version)"

if ! command -v caddy >/dev/null; then
  echo "==> Installing Caddy (web server with free HTTPS)"
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  sudo apt-get update -y
  sudo apt-get install -y caddy
fi

echo "==> Creating the textug user and folders"
id textug >/dev/null 2>&1 || sudo useradd --system --home-dir /var/lib/textug --create-home --shell /usr/sbin/nologin textug
sudo mkdir -p "$DATA_DIR" /var/lib/textug/backups
sudo chown -R textug:textug /var/lib/textug

echo "==> Getting the code from GitHub"
if [[ -d "$APP_DIR/.git" ]]; then
  sudo git -C "$APP_DIR" pull --ff-only
else
  sudo git clone "$REPO" "$APP_DIR"
fi
sudo chown -R textug:textug "$APP_DIR"
sudo git config --system --add safe.directory "$APP_DIR" || true
(cd "$APP_DIR" && sudo -u textug npm ci --omit=dev --no-audit --no-fund)

if [[ ! -f "$ENV_FILE" ]]; then
  echo "==> Writing settings to $ENV_FILE"
  sudo tee "$ENV_FILE" >/dev/null <<EOF
NODE_ENV=production
PORT=3000
HOST=127.0.0.1
DATA_DIR=$DATA_DIR
APP_URL=https://$DOMAIN
# Paste your Paystack secret key after the = to switch payments on, then: sudo systemctl restart textug
PAYSTACK_SECRET_KEY=
EOF
  sudo chmod 600 "$ENV_FILE"
fi

echo "==> Setting up the TextUG service"
sudo tee /etc/systemd/system/textug.service >/dev/null <<EOF
[Unit]
Description=TextUG
After=network-online.target
Wants=network-online.target

[Service]
User=textug
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

echo "==> Setting up HTTPS for $DOMAIN"
sudo tee /etc/caddy/Caddyfile >/dev/null <<EOF
$DOMAIN {
	encode gzip
	request_body {
		max_size 8MB
	}
	reverse_proxy 127.0.0.1:3000
}
EOF

echo "==> Opening ports 80 and 443 in the server's firewall"
# Oracle's Ubuntu images block everything except SSH by default.
for port in 80 443; do
  sudo iptables -C INPUT -p tcp --dport "$port" -m state --state NEW -j ACCEPT 2>/dev/null \
    || sudo iptables -I INPUT 1 -p tcp --dport "$port" -m state --state NEW -j ACCEPT
done
if command -v netfilter-persistent >/dev/null; then sudo netfilter-persistent save; fi

echo "==> Nightly database backup (keeps 14 days)"
sudo tee /etc/cron.d/textug-backup >/dev/null <<EOF
30 2 * * * textug /usr/bin/node $APP_DIR/deploy/backup.mjs $DATA_DIR/textug.db /var/lib/textug/backups 14 >/dev/null 2>&1
EOF

sudo systemctl daemon-reload
sudo systemctl enable textug >/dev/null
sudo systemctl restart textug
sudo systemctl restart caddy

sleep 3
if systemctl is-active --quiet textug; then
  echo
  echo "TextUG is running. Open https://$DOMAIN"
  echo "(The first visit can take up to a minute while the HTTPS certificate is issued.)"
else
  echo "TextUG didn't start. See what went wrong with: sudo journalctl -u textug -n 50"
  exit 1
fi
