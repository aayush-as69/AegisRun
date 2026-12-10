# AegisRun setup (Windows PowerShell)
$ErrorActionPreference = "Stop"
npm install
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
python -m pip install --target .aegis/pylib pytest pyflakes
npx drizzle-kit push --force
Write-Host "Done. Start with: npm run build; npm run start"
