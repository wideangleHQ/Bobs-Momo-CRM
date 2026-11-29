# Redis deployment guide

Local Redis for development, Upstash (native TCP over TLS) for the Railway API. The same code
runs in both; only environment variables differ. Background:
[audit](REDIS_INTEGRATION_AUDIT.md), [implementation log](REDIS_IMPLEMENTATION_LOG.md),
[performance results](REDIS_PERFORMANCE_RESULTS.md).

> Never put a real Upstash URL or password in a tracked file, a Compose file, a commit message,
> a document, a chat or a CI log. It belongs in Railway's Variables and nowhere else.

## 1. Local development

### Prerequisites

Docker Desktop running (`docker compose version` should answer). Alternatively a native Redis 7
listening on `127.0.0.1:6379`.

### Start, inspect, stop

The repository's `docker-compose.yml` already defines the service (Redis 7, bound to
`127.0.0.1:6379`, no persistence, `maxmemory 128mb`, `noeviction`).

```bash
docker compose up -d redis              # start Redis only
docker compose ps redis                 # STATUS should read "healthy"
docker compose exec redis redis-cli ping   # PONG
docker compose logs -f redis            # follow the log
docker compose stop redis               # stop Redis, keep Postgres running
```

`docker compose down` stops **every** service in the file, Postgres included.

### `apps/api/.env`

```env
REDIS_URL=redis://127.0.0.1:6379
REDIS_REQUIRED=true
REDIS_KEY_PREFIX=bobs-momo:local
```

- With `REDIS_REQUIRED=true` the API refuses to start if Redis is not running, which is the
  point: local behaves like production.
- Leave `REDIS_URL` out entirely to run without Redis (single process, in-memory stand-in).
- A local API refuses any prefix ending in `:prod`, so it cannot write into production keys even
  if a production URL is pasted by mistake.

### Verify

Start the API and look for:

```text
[RedisService] connected to 127.0.0.1:6379 (tls=false, prefix="bobs-momo:local:")
[RedisService] ready in 4 ms
```

Then `GET http://localhost:3001/api/v1/health/readyz` should return 200 with `"redis":"up"`,
and `docker compose exec redis redis-cli --scan --pattern 'bobs-momo:local:*'` lists keys after
you sign in.

## 2. Upstash (production)

1. **Find Railway's region first.** Railway → API service → Settings → Region. Every request
   makes 2 to 4 Redis round trips, so Upstash must be in the same region (see the performance
   results: +210 to 420 ms per request when it is not). Supabase is in Singapore
   (`ap-southeast-1`); if Railway is also there, choose AWS `ap-southeast-1` in Upstash.
2. Upstash Console → **Create Database** → Redis, type Regional, that region. TLS is always on.
3. **Eviction: leave it off.** The store holds idempotency records and refresh-replay entries
   that must not be dropped silently; every key already has a TTL.
4. **Plan:** check the plan's command allowance. Expect about 2 to 4 commands per API request,
   plus the notification bell (1 request per signed-in user per minute).
5. Database → **Connect** → **TCP** tab → copy the URL. It has this form:

   ```text
   rediss://default:<UPSTASH_PASSWORD>@<UPSTASH_ENDPOINT>:6379
   ```

   It must start with `rediss://` (two s = TLS). The API refuses plain `redis://` to a remote
   host in production. Do not use the REST URL or REST token.

## 3. Railway variables

Railway → project → **API service** → **Variables** → add:

| Variable | Value |
|---|---|
| `REDIS_URL` | The TCP URL copied from Upstash (paste directly; never via a file in the repo) |
| `REDIS_REQUIRED` | `true` |
| `REDIS_KEY_PREFIX` | `bobs-momo:prod` |

- `NODE_ENV=production` is already set by the Dockerfile.
- **Nothing Redis-related goes to Vercel.** The web app never talks to Redis.
- Order: add the variables, then deploy this version. The version currently live already reads
  `REDIS_URL` (and ignores the other two), so adding them first is safe.
- If this version is deployed **without** a working `REDIS_URL`, the new container refuses to
  start, Railway's healthcheck fails, and the previous deployment keeps serving. Nothing breaks
  for users, but the deploy does not go live until Redis is fixed.
- Switching to the `bobs-momo:prod` prefix makes any keys the current version wrote unreachable
  once: at most 24 h of idempotency records and a few minutes of caches. Nothing needs deleting,
  and nobody is signed out (sessions live in Postgres).

## 4. Deployment verification

1. Railway deploy log shows:

   ```text
   [RedisService] connected to <endpoint>.upstash.io:6379 (tls=true, prefix="bobs-momo:prod:")
   [RedisService] ready in <N> ms
   ```

   `N` above about 100 to 200 ms suggests Upstash is far from Railway.
2. `curl https://<api-host>/api/v1/health/readyz` returns HTTP 200:
   `{"status":"ok","db":"up","redis":"up","version":"<sha>"}`.
3. `curl https://<api-host>/api/v1/health/healthz` returns 200 (liveness; never checks Redis).
4. Sign in on the web app, reload twice, open the dashboard.
5. Upstash Console → Data Browser: keys appear under `bobs-momo:prod:` (for example
   `bobs-momo:prod:access:ctx:…`). Do not delete or flush anything there.
6. Phase 2 HTTP timing summary in the API log: per-request p95 should not rise by more than a
   few milliseconds.

## 5. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `REDIS_URL is not set and REDIS_REQUIRED is true` | Variable missing on this service | Add it to the API service's Variables (not the project's shared ones of another service) |
| `REDIS_URL must use rediss:// (TLS) in production` | Copied a `redis://` URL | Copy the TCP URL again; it must start `rediss://` |
| `must start with redis:// or rediss://, not https://` | Copied the REST URL | Use the **TCP** tab |
| `Redis is required but … is unreachable: authentication failed` | Wrong or rotated password | Copy the URL again from Upstash; replace the variable |
| `… unreachable: timed out after 10000 ms` / `ETIMEDOUT` | Network, wrong endpoint, or the database is paused or deleted | Check the endpoint in Upstash; check the database is active |
| `REDIS_KEY_PREFIX "…:prod" is the production namespace` locally | Production prefix in a local `.env` | Use `bobs-momo:local` |
| `/readyz` 503 with `"redis":"down"` after it was up | Upstash outage or network; the API keeps reconnecting (1 s doubling to 30 s) | Watch for `reconnected` in the log; nothing to restart |
| Local: `connect ECONNREFUSED 127.0.0.1:6379` | Container not running | `docker compose up -d redis` |
| Local: port 6379 already in use | Another Redis (for example Ubuntu's `redis-server` in WSL, or a native install) | Stop it, or point `REDIS_URL` at it (it works as well, if it is a disposable local Redis) |
| Users signed out when two tabs refresh at once | Replicas without shared Redis | Set `REDIS_URL` on every replica |

## 6. What happens during a Redis outage in production

| Feature | Behaviour |
|---|---|
| Caches (dashboard, permissions, outlets, unread counts, game config) | Read from Postgres; slower, still correct |
| Idempotent writes | Accepted without replay protection (deliberate; see audit §5) |
| Session refresh in two tabs at the same moment | One tab is signed out (fails safe) |
| Sign-in and game rate limits | Not enforced; per-account lockout still works |
| Readiness | 503 until Redis is back; the process is not restarted |
| New deploys | Fail to start until Redis is reachable |
