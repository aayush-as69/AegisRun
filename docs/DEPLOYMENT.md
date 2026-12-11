# Deployment

## Architecture

```
            ┌──────────── control plane ────────────┐        ┌──────────── execution plane ─────────────┐
 browser ──▶│ web (Next.js UI + API)                 │        │ worker × N  (npm run worker)              │
            │  • creates executions, seals vaults    │        │  • leases jobs, heart-beats               │
            │  • enqueues jobs, serves traces/SSE    │        │  • drives the orchestrator                │
            └───────────────┬────────────────────────┘        │  • starts one sandbox container per cmd   │
                            │                                 └──────┬───────────────────┬────────────────┘
                            ▼                                        ▼                   ▼
                      PostgreSQL (state, queue, audit) ◀──────────────┘          Docker daemon (rootless
                                                                                  preferred / gVisor)
            shared data dir (AEGIS_DATA_DIR): run directories + vaults, same absolute path on web and workers
```

* The web tier never executes tasks; it can scale and restart independently.
* Workers need PostgreSQL, the shared data directory and a Docker daemon. Long-running sandboxed execution does **not**
  fit serverless hosting; run workers on VMs or container hosts you control.
* The data directory must be shared (local disk on a single host, or a network filesystem) and mounted at the **same
  absolute path** in the web and worker containers, because sandbox bind mounts use host paths.

## Single host (Docker Compose)

```bash
docker build -t aegisrun-sandbox:latest -f infrastructure/docker/sandbox.Dockerfile .
sudo mkdir -p /srv/aegisrun
docker compose up --build -d            # db, web (127.0.0.1:3000), worker
docker compose up -d --scale worker=3   # more workers
```

The worker mounts the Docker socket, which makes it root-equivalent on that host. Prefer a rootless daemon via
`DOCKER_HOST`, and/or gVisor (`AEGIS_SANDBOX_RUNTIME=runsc`). The worker image installs Debian's `docker.io` CLI.
Compose binds ports to 127.0.0.1. The API requires tokens (see `docs/API.md`), but it does not terminate TLS: put a
reverse proxy with HTTPS in front before exposing it beyond the host.

## Outbound proxies and rate-limited providers

* **Behind an HTTP(S) proxy.** Node's built-in `fetch`, which the model adapters use, ignores `HTTPS_PROXY` unless
  `NODE_USE_ENV_PROXY=1` is set (Node ≥ 22.21). Without it, every model call fails with `network error: fetch failed`
  and the provider's circuit breaker opens. Add a custom CA with `NODE_EXTRA_CA_CERTS` if the proxy intercepts TLS.
* **Low rate limits** (free tiers with a few thousand tokens per minute): rate-limit responses are retried after the
  provider's `Retry-After` and do not count against the circuit breaker. Raise `AEGIS_PROVIDER_RETRIES` (default 2,
  max 10) and `AEGIS_PROVIDER_MAX_DELAY_MS` (default 20000, max 300000) so the waits fit the provider's window, e.g.
  `AEGIS_PROVIDER_RETRIES=8` and `AEGIS_PROVIDER_MAX_DELAY_MS=65000` for a per-minute token limit.

## Without containers for the control plane

Linux/macOS: `infrastructure/scripts/setup.sh`. Windows (PowerShell, Docker Desktop with Linux containers):
`infrastructure/scripts/setup.ps1`. Both install dependencies, create `.env`, apply migrations and build the sandbox
image (or warn that executions will be blocked until Docker is available). Then either:

```bash
npm run dev                         # with AEGIS_INLINE_WORKER=1: one process for UI, API and a worker
# or
npm run build && npm start          # web
npm run worker                      # in another terminal (or several)
```

## Health and readiness

* Web: `GET /api/health` (database reachable).
* Worker: set `AEGIS_WORKER_HEALTH_PORT`; `GET /healthz` (process alive, job stats) and `GET /readyz` (database and
  sandbox ready; 503 with reasons otherwise).

## Migrations

`node scripts/migrate.mjs` applies `drizzle/*.sql` in order, once each, in a transaction per file, recording checksums in
`aegis_migrations` (a changed, already-applied file is an error). `--check` exits 1 if anything is pending. Databases
created by the old `drizzle-kit push` setup are detected and `0000_init` is recorded as a baseline. The web image runs
migrations on start.

## Graceful shutdown

Workers handle SIGTERM/SIGINT: stop claiming, wait `AEGIS_WORKER_GRACE_MS` (default 10 s), release unfinished jobs to
the queue. Compose sets `stop_grace_period: 15s`.

## Backup and restore

All durable state is PostgreSQL plus the data directory (run directories and vaults).

```bash
pg_dump --format=custom "$DATABASE_URL" > aegis.dump
tar -C /srv/aegisrun -czf aegis-data.tgz runs vault
# restore
pg_restore --clean --if-exists -d "$DATABASE_URL" aegis.dump
tar -C /srv/aegisrun -xzf aegis-data.tgz
```

Stop workers before restoring. Active executions resume from their checkpoints once workers start again.

## Known gaps

No authentication/RBAC, no structured log shipping or OpenTelemetry export, no Kubernetes manifests, no automated backup.
