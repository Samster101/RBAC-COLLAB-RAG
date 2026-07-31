#!/usr/bin/env bash
set -e

ROOT="$(cd "$(dirname "$0")" && pwd)"

# Detect OS: Windows (Git Bash / MSYS) uses Scripts/, Unix uses bin/
if [[ "$OSTYPE" == "msys" || "$OSTYPE" == "cygwin" || "$OSTYPE" == "win32" ]]; then
  VENV_BIN=".venv/Scripts"
  PYTHON="${PYTHON:-python}"
else
  VENV_BIN=".venv/bin"
  PYTHON="${PYTHON:-python3}"
fi

# ── Infra ──────────────────────────────────────────────────────────────────
echo "Starting infra (db, redis, minio)..."
docker compose -f "$ROOT/docker-compose.dev.yml" up -d

echo "Waiting for Postgres to be ready..."
until docker compose -f "$ROOT/docker-compose.dev.yml" exec -T db pg_isready -U docmost -d docmost >/dev/null 2>&1; do
  sleep 1
done
echo "Postgres ready."

# ── RAG service ────────────────────────────────────────────────────────────
echo "Starting rag-service..."
cd "$ROOT/rag-service"
if [ ! -d .venv ]; then
  "$PYTHON" -m venv .venv
  "$VENV_BIN/pip" install -r requirements.txt
fi
"$VENV_BIN/uvicorn" main:app --host 0.0.0.0 --port 8000 --reload &
RAG_PID=$!

# ── Docmost ────────────────────────────────────────────────────────────────
echo "Starting docmost..."
cd "$ROOT/docmost"
if [ ! -d node_modules ]; then
  pnpm install --frozen-lockfile
fi
pnpm dev &
DOCMOST_PID=$!

echo ""
echo "Dev stack running:"
echo "  Docmost:     http://localhost:3000"
echo "  RAG service: http://localhost:8000"
echo "  MinIO UI:    http://localhost:9001  (minioadmin / minioadmin)"
echo ""
echo "Press Ctrl+C to stop all services."

trap "kill $RAG_PID $DOCMOST_PID 2>/dev/null; docker compose -f '$ROOT/docker-compose.dev.yml' stop" EXIT INT
wait
