#!/usr/bin/env bash
# Get the latest code from GitHub and restart TextUG. Accounts, messages and photos are kept.
#   bash /opt/textug/deploy/update.sh
set -euo pipefail
APP_DIR=/opt/textug

echo "==> Backing up the database first"
sudo -u textug /usr/bin/node "$APP_DIR/deploy/backup.mjs" /var/lib/textug/data/textug.db /var/lib/textug/backups 14

echo "==> Pulling the latest code"
sudo git -C "$APP_DIR" pull --ff-only
sudo chown -R textug:textug "$APP_DIR"
(cd "$APP_DIR" && sudo -u textug npm ci --omit=dev --no-audit --no-fund)

echo "==> Restarting"
sudo systemctl restart textug
sleep 2
if systemctl is-active --quiet textug; then
  echo "Updated and running."
else
  echo "TextUG didn't start. See: sudo journalctl -u textug -n 50"
  exit 1
fi
