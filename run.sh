#!/usr/bin/env bash
# Start Cloud S3 (optional HTTP(S)_PROXY / proxy.env for corporate networks).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8787}"

if [[ -n "${HTTPS_PROXY:-}" || -n "${HTTP_PROXY:-}" || -n "${https_proxy:-}" || -n "${http_proxy:-}" ]]; then
  echo "Proxy (from environment): ${HTTPS_PROXY:-${https_proxy:-${HTTP_PROXY:-$http_proxy}}}"
elif [[ -f "$ROOT/proxy.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/proxy.env"
  set +a
  echo "Proxy (from proxy.env): ${HTTPS_PROXY:-${HTTP_PROXY:-not set}}"
else
  echo "No proxy set (fine for local MinIO / direct internet)."
  echo "Optional: cp proxy.env.example proxy.env"
fi

# Keep browser ↔ UI off the proxy
export NO_PROXY="${NO_PROXY:-127.0.0.1,localhost,::1}"
export no_proxy="${no_proxy:-$NO_PROXY}"

if [[ ! -d .venv ]]; then
  python3 -m venv .venv
fi

# shellcheck disable=SC1091
source .venv/bin/activate
pip install -q -r requirements.txt

echo "Cloud S3 → http://${HOST}:${PORT}"
if [[ "$HOST" == "0.0.0.0" ]]; then
  echo "LAN mode: open http://<your-ip>:${PORT}"
fi

exec uvicorn main:app --host "$HOST" --port "$PORT"
