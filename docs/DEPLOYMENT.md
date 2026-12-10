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
Compose binds ports to 127.0.0.1 because the API has no authentication yet: put an authenticating reverse proxy in front.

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
