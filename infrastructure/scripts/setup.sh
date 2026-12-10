#!/usr/bin/env bash
set -euo pipefail
npm install
[ -f .env ] || cp .env.example .env
python3 -m pip install --target .aegis/pylib pytest pyflakes
npx drizzle-kit push --force
echo "Done. Start with: npm run build && npm run start"
