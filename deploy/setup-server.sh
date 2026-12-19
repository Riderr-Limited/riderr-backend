#!/usr/bin/env bash
# One-time setup for a fresh Ubuntu 24.04 AWS Lightsail instance.
# Installs Node 22, PM2, Nginx (with WebSocket support) and a Let's Encrypt
# certificate, and creates the app folder that GitHub Actions deploys into.
#
# Usage (on the server, as the default "ubuntu" user):
#   DOMAIN=api.example.com EMAIL=you@example.com bash setup-server.sh
#
# See DEPLOY.md for the full walkthrough.
set -euo pipefail

DOMAIN="${DOMAIN:?Set DOMAIN, e.g. DOMAIN=api.example.com}"
EMAIL="${EMAIL:?Set EMAIL for certificate expiry notices}"
APP_DIR="${APP_DIR:-/home/ubuntu/riderr-backend}"
APP_PORT="${APP_PORT:-5000}"
APP_USER="$(whoami)"

echo "==> Updating packages"
sudo apt-get update -y
sudo DEBIAN_FRONTEND=noninteractive apt-get upgrade -y
sudo apt-get install -y curl git rsync nginx certbot python3-certbot-nginx

echo "==> Adding 2 GB swap (helps npm ci and sharp on small instances)"
if ! swapon --show | grep -q /swapfile; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
fi

echo "==> Installing Node.js 22"
if ! command -v node >/dev/null || ! node -v | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
node -v

echo "==> Installing PM2 and starting it on boot"
sudo npm install -g pm2
sudo env PATH="$PATH" pm2 startup systemd -u "$APP_USER" --hp "$HOME"
pm2 install pm2-logrotate || true

echo "==> Creating app folders"
mkdir -p "$APP_DIR/uploads" "$APP_DIR/private_uploads"
chmod 700 "$APP_DIR/private_uploads"

echo "==> Configuring Nginx for $DOMAIN"
sudo tee /etc/nginx/sites-available/riderr-backend >/dev/null <<NGINX
server {
    listen 80;
    server_name ${DOMAIN};

    # Driver/KYC routes accept several documents in one request.
    client_max_body_size 50M;

    location / {
        proxy_pass http://127.0.0.1:${APP_PORT};
        proxy_http_version 1.1;

        # WebSocket upgrade for Socket.IO
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";

        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;

        # Keep idle sockets open
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
NGINX
sudo ln -sf /etc/nginx/sites-available/riderr-backend /etc/nginx/sites-enabled/riderr-backend
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx

echo "==> Requesting HTTPS certificate"
echo "    (DNS for $DOMAIN must already point at this server's static IP)"
sudo certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$EMAIL" --redirect

echo
echo "Done. Next steps:"
echo "  1. Create $APP_DIR/.env with your production settings (chmod 600)."
echo "  2. Add the GitHub secrets listed in DEPLOY.md and push to main."
