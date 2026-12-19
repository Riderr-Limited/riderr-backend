# Deploying to AWS Lightsail

The backend runs as a single Node process on an AWS Lightsail server, kept running by
PM2 behind Nginx (HTTPS and WebSockets). Every push to `main` deploys automatically
through [.github/workflows/deploy-lightsail.yml](.github/workflows/deploy-lightsail.yml).

| Piece | Where |
|---|---|
| Server setup (run once) | [deploy/setup-server.sh](deploy/setup-server.sh) |
| Process config | [ecosystem.config.cjs](ecosystem.config.cjs) |
| CI deploy | [.github/workflows/deploy-lightsail.yml](.github/workflows/deploy-lightsail.yml) |

## 1. Create the server

1. In the Lightsail console, create an instance:
   - **Region:** London (`eu-west-2`) or Frankfurt (`eu-central-1`), closest to Nigeria.
   - **Platform:** Linux/Unix, **OS Only → Ubuntu 24.04 LTS**.
   - **Plan:** 2 GB RAM (about $12/month). Do not go below 1 GB: `sharp` and `npm ci` need the memory.
2. **Networking tab:** create a **static IP** and attach it to the instance.
   Under the IPv4 firewall, allow **HTTP (80)** and **HTTPS (443)** as well as SSH (22).
   Do not open port 5000; Nginx is the only way in.
3. **DNS:** point an `A` record such as `api.yourdomain.com` at the static IP.
4. **MongoDB Atlas:** put the cluster in the same AWS region, and add the static IP
   to Atlas **Network Access**.

## 2. Run the setup script

From your machine (the SSH key comes from Lightsail → Account → SSH keys):

```bash
scp -i LightsailKey.pem deploy/setup-server.sh ubuntu@<STATIC_IP>:~
ssh -i LightsailKey.pem ubuntu@<STATIC_IP>
DOMAIN=api.yourdomain.com EMAIL=you@yourdomain.com bash setup-server.sh
```

This installs Node 22, PM2 (started on boot, with log rotation), Nginx with WebSocket
support and a 50 MB upload limit, a Let's Encrypt certificate, and 2 GB of swap.

## 3. Add the production `.env`

Still on the server:

```bash
nano ~/riderr-backend/.env      # paste production values
chmod 600 ~/riderr-backend/.env
```

Use production values: `NODE_ENV=production`, `PORT=5000`, the Atlas `MONGODB_URL`,
new long random `JWT_SECRET` / `JWT_REFRESH_SECRET`, live Flutterwave / Twilio /
Resend / Prembly / Youverify keys, and `FRONTEND_URL` / `CLIENT_URL` set to the real
front-end domains (they control CORS).

The `.env` file lives only on the server. Deploys never touch it.

## 4. Set up GitHub deploys

Create a key just for deploying (on your machine), and allow it on the server:

```bash
ssh-keygen -t ed25519 -f riderr_deploy -N "" -C "github-actions-deploy"
ssh-copy-id -i riderr_deploy.pub -o "IdentityFile LightsailKey.pem" ubuntu@<STATIC_IP>
```

In GitHub, go to **Settings → Secrets and variables → Actions** and add:

| Secret | Value |
|---|---|
| `LIGHTSAIL_HOST` | the static IP |
| `LIGHTSAIL_USER` | `ubuntu` |
| `LIGHTSAIL_SSH_KEY` | full contents of `riderr_deploy` (the private key) |
| `LIGHTSAIL_APP_DIR` | optional; defaults to `/home/ubuntu/riderr-backend` |

Then run the workflow from the **Actions** tab ("Deploy to AWS Lightsail" → Run workflow),
or push to `main`. Until the secrets exist, the workflow skips the deploy.

## What a deploy does

1. Copies the repo to the server with `rsync`. It never copies or deletes
   `node_modules/`, `uploads/`, `private_uploads/` or `.env`.
2. Runs `npm ci --omit=dev` on the server, so native modules (`sharp`, `bcrypt`)
   are built for Linux.
3. Reloads the app with PM2.
4. Checks `GET /api/health`. If it doesn't respond within about a minute, the run
   fails and prints the last 50 log lines.

## Day-to-day commands (on the server)

```bash
pm2 status
pm2 logs riderr-backend           # live logs
pm2 restart riderr-backend
sudo certbot renew --dry-run      # renewal runs automatically; this only tests it
```

## Things to know

- **Keep one instance.** The cron jobs in `jobs/` and the Socket.IO rooms assume a single
  process. Running more needs the Socket.IO Redis adapter and a lock around the cron jobs.

## Several servers (failover)

The app keeps an ordered list of servers and moves to the next one when the active server
stops answering (`config/servers.ts` in the app). Every server shares the same MongoDB Atlas
database. For a server to be part of that list:

| Setting | Value |
|---|---|
| Same `.env` as the others | Especially `MONGODB_URL`, `JWT_SECRET` and `JWT_REFRESH_SECRET`: if they differ, users are logged out when the app switches server |
| `BACKEND_URL` | **This server's own address**, e.g. `https://backapi.riderr.ng`. Payment callbacks go back to the server that started the payment. |
| `SERVER_URLS` | The full list, in order, the same on every server, e.g. `https://backapi.riderr.ng,https://<google>,https://riderr-backend.onrender.com,https://<spare>`. The app downloads it from `GET /api/servers`, so a new backup server needs no app release. |
| `SERVER_NAME` | Optional label shown in the logs, e.g. `aws` |
| Atlas Network Access, Flutterwave IP whitelist | Add the server's IP |

**Background jobs** run on exactly one server. The servers agree through a lock document in
MongoDB (`joblocks` collection, see `utils/jobLeader.js`). If that server stops, another one
takes over: within about 15 seconds after a clean shutdown, and within about a minute after a
crash. Logs show `Background jobs: this server (...) is now running them`.
`RUN_JOBS=false` keeps a server out of it entirely.

**The Flutterwave webhook** can only point at one address. Point it at the preferred server.
If that server is down, the payment-check job (`jobs/paymentReconcile.js`, on whichever
server runs the jobs) asks Flutterwave about pending payments every 2 minutes, so payments are
still confirmed.

**Not shared yet:** uploaded files are saved on the disk of the server that received them, so
they are missing on the other servers. Move them to shared storage (S3) before relying on
failover.
- **Uploads live on the server's disk.** They survive deploys and restarts, but not losing
  the instance. Turn on **automatic snapshots** for the instance in Lightsail, and plan to
  move uploads to S3 later.
