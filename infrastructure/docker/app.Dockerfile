# AegisRun control plane: web UI + API (target "web") and execution worker (target "worker").
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# The build imports route modules; a placeholder URL is enough (no connection is made at build time).
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends git tini ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build /app /app
RUN useradd -m -u 10002 aegis && mkdir -p /app/.aegis && chown -R aegis /app/.aegis
ENTRYPOINT ["/usr/bin/tini", "--"]

FROM runtime AS web
USER aegis
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["sh", "-c", "node scripts/migrate.mjs && exec npx next start -p 3000"]

# The worker needs to start sandbox containers, so it talks to a Docker daemon (DOCKER_HOST or a mounted socket).
# That access stays in the worker: it is never passed into sandbox containers. Prefer a rootless Docker daemon.
# Docker's CLI is installed from Debian's package to keep the image small.
FROM runtime AS worker
RUN apt-get update && apt-get install -y --no-install-recommends docker.io && rm -rf /var/lib/apt/lists/*
ENV AEGIS_WORKER_HEALTH_PORT=8081
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:8081/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/worker/index.js"]
