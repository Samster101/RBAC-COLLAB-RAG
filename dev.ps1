#Requires -Version 5.1
$ErrorActionPreference = 'Stop'

$ROOT = $PSScriptRoot

# ── Infra ──────────────────────────────────────────────────────────────────
Write-Host "Starting infra (db, redis, minio)..."
docker compose -f "$ROOT\docker-compose.dev.yml" up -d

Write-Host "Waiting for Postgres to be ready..."
while ($true) {
    $result = docker compose -f "$ROOT\docker-compose.dev.yml" exec -T db pg_isready -U docmost -d docmost 2>&1
    if ($LASTEXITCODE -eq 0) { break }
    Start-Sleep -Seconds 1
}
Write-Host "Postgres ready."

# ── RAG service ────────────────────────────────────────────────────────────
Write-Host "Starting rag-service..."
Push-Location "$ROOT\rag-service"
if (-not (Test-Path ".venv")) {
    python -m venv .venv
    .\.venv\Scripts\pip install -r requirements.txt
}
$ragProc = Start-Process -NoNewWindow -PassThru -FilePath "cmd.exe" `
    -ArgumentList "/c .\.venv\Scripts\uvicorn.exe main:app --host 0.0.0.0 --port 8000 --reload" `
    -WorkingDirectory "$ROOT\rag-service"
Pop-Location

# ── Docmost ────────────────────────────────────────────────────────────────
Write-Host "Starting docmost..."
Push-Location "$ROOT\docmost"
if (-not (Test-Path "node_modules")) {
    & cmd.exe /c "pnpm install --frozen-lockfile"
}
$docmostProc = Start-Process -NoNewWindow -PassThru -FilePath "cmd.exe" `
    -ArgumentList "/c pnpm dev" -WorkingDirectory "$ROOT\docmost"
Pop-Location

Write-Host ""
Write-Host "Dev stack running:"
Write-Host "  Docmost:     http://localhost:3000"
Write-Host "  RAG service: http://localhost:8000"
Write-Host "  MinIO UI:    http://localhost:9001  (minioadmin / minioadmin)"
Write-Host ""
Write-Host "Press Ctrl+C to stop all services."

try {
    Wait-Process -Id $ragProc.Id, $docmostProc.Id
} finally {
    Write-Host "Stopping services..."
    if (-not $ragProc.HasExited)     { Stop-Process -Id $ragProc.Id     -Force -ErrorAction SilentlyContinue }
    if (-not $docmostProc.HasExited) { Stop-Process -Id $docmostProc.Id -Force -ErrorAction SilentlyContinue }
    docker compose -f "$ROOT\docker-compose.dev.yml" stop
}
