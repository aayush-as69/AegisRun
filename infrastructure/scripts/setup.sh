#!/usr/bin/env bash
# AegisRun local setup (Linux / macOS). Requires Node 22+, PostgreSQL 16 reachable via DATABASE_URL, Docker.
set -euo pipefail
cd "$(dirname "$0")/../.."
npm ci
[ -f .env ] || cp .env.example .env
set -a; . ./.env; set +a
node scripts/migrate.mjs
if docker info >/dev/null 2>&1; then
  docker build -t "${AEGIS_SANDBOX_IMAGE:-aegisrun-sandbox:latest}" -f infrastructure/docker/sandbox.Dockerfile .
else
  echo "WARNING: Docker is not reachable. Executions will be BLOCKED until a secure sandbox is available."
  echo "         Install Docker and re-run this script. (Development-only alternative: see AEGIS_SANDBOX in .env.)"
fi
if [ "$(node bin/aegisrun.js token list --json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).filter(t=>!t.revokedAt).length))')" = "0" ]; then
  echo "Creating the first admin token (shown once):"
  node bin/aegisrun.js token create --name admin --role admin
fi
echo "Done. Start: npm run dev   (with AEGIS_INLINE_WORKER=1)   or   npm run build && npm start  +  npm run worker"
