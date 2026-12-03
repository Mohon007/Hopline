# Hopline: multi-tenant WhatsApp messaging gateway (MVP)

Customers sign up, link their own WhatsApp number by scanning a QR code, create an API key, and send text
messages from their backend with `POST /v1/messages`. Delivery updates and incoming messages are pushed to their
HTTPS webhook. WhatsApp connectivity uses [Baileys](https://github.com/WhiskeySockets/Baileys) (linked device),
**not** the Meta Cloud API.

> Linked-device automation is not an official WhatsApp API and is against WhatsApp's terms of service. Numbers can
> be restricted or banned, especially for bulk or unsolicited messages. Tell your customers this.

```
browser ──► hopline-api (Fastify + dashboard) ──► SQL Server  ◄── hopline-worker (Baileys, sole owner of
backend ──►        │  202 after SQL commit           ▲                │      every WhatsApp connection)
                   └──► hopline-redis (BullMQ) ──────┼────────────────┘
                                                     └─ outbox relay re-enqueues anything Redis missed
```

| Folder | What |
|---|---|
| `server/src/api` | API process: auth, dashboard API, public `/v1` API, serves the built dashboard |
| `server/src/worker` | Worker process: SQL lease, Baileys sessions, send/receipt/webhook processing |
| `server/migrations` | Versioned SQL Server migrations (`NNNN_name.sql`) |
| `web/` | React + Vite + Mantine dashboard |
| `compose*.yaml`, `Dockerfile`, `.env.example` | Deployment |
| `docs/API.md` | Public API reference (also in the dashboard under *API docs*) |

## Local development

Needs Node.js 24 LTS, a SQL Server you can create a database on, and Redis (optional: the API accepts messages
without it and the worker's relay catches up).

```bash
npm ci
cp .env.example .env          # set DB_*, DATA_ENCRYPTION_KEY, REDIS_URL=redis://127.0.0.1:6379, COOKIE_SECURE=false
set -a; . ./.env; set +a
npm run migrate -- up         # server/src/db/migrate.ts
npm run dev:api               # http://127.0.0.1:8080
npm run dev:worker
npm run dev:web               # http://127.0.0.1:5173 (proxies /api and /v1 to :8080)
npm run build && npm test
```

Tests: unit tests always run. The SQL integration tests use a disposable database (default on Windows:
`(local)` / `HoplineTest` via ODBC). On other systems set `TEST_DB_DRIVER=tedious TEST_DB_HOST=… TEST_DB_NAME=…
TEST_DB_USER=… TEST_DB_PASSWORD=…`. **The test database is wiped on every run.**

---

## Deploy on an existing Docker host

The app runs as its **own Compose project** (`hopline`): `hopline-api`, `hopline-worker`, `hopline-redis`.
It never creates a SQL Server container, never runs migrations by itself, and binds its host port to
`127.0.0.1` by default. Nothing below stops or changes your other containers.

### 1. Create the database and a login (once)

Run this on your SQL Server as an admin. If SQL Server runs in Docker under another Compose project
(example: the `sql` service in `/opt/trackingsystem`), open `sqlcmd` inside it:

```bash
cd /opt/trackingsystem
docker compose exec sql bash -c '/opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -P "$MSSQL_SA_PASSWORD"'
```

```sql
CREATE DATABASE HoplineDb;
GO
CREATE LOGIN hopline_app WITH PASSWORD = 'REPLACE-with-a-long-random-password', CHECK_POLICY = ON;
GO
USE HoplineDb;
CREATE USER hopline_app FOR LOGIN hopline_app;
ALTER ROLE db_owner ADD MEMBER hopline_app;   -- owner of this database only (migrations need DDL)
GO
```

### 2. Get the code and configure

```bash
sudo mkdir -p /opt/hopline && sudo chown "$USER" /opt/hopline
git clone <your-repo-url> /opt/hopline        # or copy this folder there
cd /opt/hopline
cp .env.example .env && chmod 600 .env
openssl rand -base64 32                       # paste into DATA_ENCRYPTION_KEY
nano .env
```

Find your network and SQL host instead of guessing:

```bash
docker network ls                                         # e.g. trackingsystem_default
docker network inspect <network> --format '{{range .Containers}}{{.Name}} {{end}}'
```

- **SQL Server in Docker** (another Compose project): `COMPOSE_FILE=compose.yaml:compose.sql-network.yaml`,
  `SQL_DOCKER_NETWORK=<that network>`, `DB_HOST=<its service name, e.g. sql>`, `DB_PORT=1433`, and
  `DB_TRUST_SERVER_CERT=true` if it uses its default self-signed certificate.
- **SQL Server elsewhere**: `COMPOSE_FILE=compose.yaml`, `DB_HOST=<hostname/IP reachable from containers>`, `DB_PORT=<port>`.
- Pick a free host port: `APP_PORT=8090` (check with `ss -ltnp | grep 8090`).
- Behind a reverse proxy: `TRUST_PROXY=true` and `PUBLIC_URL=https://<your domain>`.

Check the merged configuration before starting anything:

```bash
docker compose config --quiet && docker compose config --services
```

### 3. Build, migrate, start

```bash
TAG=$(git rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M)
docker build -t hopline:$TAG .
sed -i "s/^APP_IMAGE=.*/APP_IMAGE=hopline:$TAG/" .env

docker compose run --rm --no-deps hopline-api node dist/db/migrate.js status
docker compose run --rm --no-deps hopline-api node dist/db/migrate.js up      # you run this, explicitly

docker compose up -d
docker compose ps                                     # all three "healthy" after ~30-90s
curl -s http://127.0.0.1:${APP_PORT:-8080}/readyz     # {"ok":true,"sql":true,"redis":"up"}
```

API and worker refuse to start while migrations are pending. Their logs say which ones.

### 4. Reverse proxy

**Containerized proxy** (Caddy, Traefik, nginx in Docker): the proxy must share a network with `hopline-api`.
- If the proxy is on the same network as SQL Server, `compose.sql-network.yaml` already attaches the API there
  with the unique alias `hopline-api`.
- Otherwise add `compose.proxy-network.yaml` to `COMPOSE_FILE` and set `PROXY_DOCKER_NETWORK`. Only the API joins it.

Then point the proxy at `hopline-api:8080`. Caddy example:

```caddy
wa.example.com {
	encode gzip
	reverse_proxy hopline-api:8080
}
```

**Proxy on the host** (systemd nginx/Caddy): proxy to `http://127.0.0.1:<APP_PORT>`.

Point the domain's DNS A record at the server before reloading the proxy, so it can get a certificate.

### Operations

```bash
docker compose logs -f --tail=200 hopline-api hopline-worker   # logs
docker compose ps                                              # health
docker compose restart hopline-worker                          # sessions resume without rescanning
docker compose down                                            # stops only this project (Redis volume kept)
```

**Update**

```bash
cd /opt/hopline && git pull
TAG=$(git rev-parse --short HEAD) && docker build -t hopline:$TAG .
sed -i "s/^APP_IMAGE=.*/APP_IMAGE=hopline:$TAG/" .env
docker compose run --rm --no-deps hopline-api node dist/db/migrate.js status
# if anything is pending: back up the database, then run "... migrate.js up"
docker compose up -d
```

**Roll back the app image**

```bash
docker image ls hopline                                  # previous tags are still local
sed -i "s/^APP_IMAGE=.*/APP_IMAGE=hopline:<previous-tag>/" .env
docker compose up -d
```

Migrations are forward-only. Rolling back the image is safe while the newer migrations only added things.
Otherwise restore the database backup taken before `migrate.js up`.

**Backups**: back up `HoplineDb` and keep `DATA_ENCRYPTION_KEY` somewhere safe outside the server. Without the
key, stored WhatsApp credentials and webhook secrets cannot be decrypted: every number must be re-paired and
every webhook secret rotated.

```bash
cd /opt/trackingsystem && docker compose exec sql bash -c \
  '/opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -P "$MSSQL_SA_PASSWORD" -Q "BACKUP DATABASE HoplineDb TO DISK=N'"'"'/var/opt/mssql/HoplineDb.bak'"'"' WITH INIT"'
```

### CI/CD (GitHub Actions, same flow as TrackingSystem)

`master` holds the code. Every push to **`production`** runs `.github/workflows/deploy.yml`:
1. install, build, run the tests
2. build the Docker image and push it to `ghcr.io/<owner>/<repo>:<commit>`
3. over SSH: copy the compose files to `/opt/hopline`, pull the image, set `APP_IMAGE` in `.env`
4. run `migrate.js check`. **If migrations are pending it restores the previous `APP_IMAGE` and stops.** It never
   runs them: back up the database, run `migrate.js up` yourself, then re-run the workflow
5. run `docker compose up -d` and wait until `hopline-api` is healthy (prints the rollback command if not)

One-time setup:

- **GitHub repo → Settings → Secrets and variables → Actions**: `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`
  (the same values the TrackingSystem repo uses work, e.g. user `deploy`).
- **Server** (as root):
  ```bash
  mkdir -p /opt/hopline && chown deploy:deploy /opt/hopline
  # as deploy: create /opt/hopline/.env from .env.example (steps 1-2 above). The compose files arrive with the first deploy.
  ```
- **First release**: push `production`. The run stops at step 4 because the schema is empty (expected). Then:
  ```bash
  cd /opt/hopline
  IMG=ghcr.io/<owner>/<repo>:<commit>          # printed in the workflow log
  sed -i "s#^APP_IMAGE=.*#APP_IMAGE=$IMG#" .env
  docker compose run --rm --no-deps hopline-api node dist/db/migrate.js up
  ```
  Re-run the workflow (Actions → Deploy Hopline → Re-run). Later releases: `git push origin master:production`.

---

## Manual smoke test (needs a real phone)

Use a spare WhatsApp number, not your main business line.

1. Open the dashboard, sign up, then *Connected numbers* → **Connect WhatsApp**. Scan the QR code with
   WhatsApp → Settings → Linked devices → Link a device. The QR disappears and the card shows **Connected**
   with the phone number.
2. *API keys* → **Create key** and copy it. Copy the session ID from the number's card.
3. Send a message to a second phone:
   ```bash
   export B=https://wa.example.com K=hl_live_... S=<session-id>
   curl -s -X POST $B/v1/messages -H "Authorization: Bearer $K" -H "Content-Type: application/json" \
     -H "Idempotency-Key: smoke-1" -d "{\"sessionId\":\"$S\",\"to\":\"+8801XXXXXXXXX\",\"text\":\"Hello from Hopline\"}"
   curl -s $B/v1/messages/<id> -H "Authorization: Bearer $K"     # queued → sent → delivered (→ read)
   ```
   Run the POST again with the same Idempotency-Key: same `id`, no second message.
4. *Webhooks* → add an HTTPS endpoint you control (for example a request-inspector URL) → **Send test event**.
   Reply from the second phone and check that `message.received` arrives with a valid `Hopline-Signature`.
5. `docker compose restart hopline-worker`. The card goes back to **Connected** without scanning. Send again (step 3, new key).
6. On the phone, remove the linked device. The card shows **Scan QR again** and the worker stops reconnecting.

## Security notes

- Passwords: scrypt. API keys: 256-bit random, only SHA-256 stored, shown once, revocable.
- Baileys credentials and Signal keys live only in SQL Server, AES-256-GCM encrypted with `DATA_ENCRYPTION_KEY`
  and bound to their session/key id. No auth folder on disk.
- All rows carry `tenant_id`; every dashboard and API query filters by the caller's tenant (other tenants' ids return 404).
- Logs never contain QR codes, credentials, API keys, passwords or message bodies (pino redaction plus a sanitizing
  Baileys logger adapter).
- Webhooks: https only, HMAC-SHA256 over `timestamp.eventId.body`, private/loopback/link-local/CGNAT/internal
  addresses blocked at registration and at every delivery (including 307/308 redirect targets), pinned to the
  validated IP to prevent DNS rebinding.
- One worker at a time holds a lease in SQL Server; only it opens WhatsApp connections.

## Not in this MVP

Billing, campaigns, media, OTP templates, group messages, per-user roles, and horizontal scaling of the worker.
