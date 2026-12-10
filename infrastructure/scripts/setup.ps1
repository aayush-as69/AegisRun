# AegisRun local setup (Windows PowerShell). Requires Node 22+, PostgreSQL 16, Docker Desktop (Linux containers).
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..\..")
npm ci
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
Get-Content .env | Where-Object { $_ -match '^\s*([A-Z_]+)=(.*)$' } | ForEach-Object {
  $k = $Matches[1]; $v = ($Matches[2] -replace '\s+#.*$', '').Trim()
  if ($v) { [Environment]::SetEnvironmentVariable($k, $v) }
}
node scripts/migrate.mjs
docker info *> $null
if ($LASTEXITCODE -eq 0) {
  $img = if ($env:AEGIS_SANDBOX_IMAGE) { $env:AEGIS_SANDBOX_IMAGE } else { "aegisrun-sandbox:latest" }
  docker build -t $img -f infrastructure/docker/sandbox.Dockerfile .
} else {
  Write-Warning "Docker is not reachable. Executions will be BLOCKED until a secure sandbox is available. Start Docker Desktop and re-run."
}
Write-Host "Done. Start: npm run dev  (AEGIS_INLINE_WORKER=1)  or  npm run build; npm start  plus  npm run worker"
