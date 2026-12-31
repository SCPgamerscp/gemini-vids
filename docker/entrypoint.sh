#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:99}"
SCREEN_RES="${SCREEN_RES:-1280x800x24}"
PORT="${PORT:-8080}"

# Detect Codespaces workspace so `git pull` updates take effect without a full container rebuild
APP_DIR="/app"
if [ -f "/workspaces/gemini-vids/package.json" ]; then
  APP_DIR="/workspaces/gemini-vids"
elif [ -f "${PWD}/package.json" ] && grep -q '"name": "gemini-vids"' "${PWD}/package.json" 2>/dev/null; then
  APP_DIR="${PWD}"
fi

# Choose writable DATA_DIR
DATA_DIR="${DATA_DIR:-/data}"
if ! mkdir -p "${DATA_DIR}/chrome-profile" "${DATA_DIR}/vids-home" "${DATA_DIR}/vids-out" 2>/dev/null; then
  DATA_DIR="${APP_DIR}/data"
  mkdir -p "${DATA_DIR}/chrome-profile" "${DATA_DIR}/vids-home" "${DATA_DIR}/vids-out"
fi
export DATA_DIR

# Start Xvfb / fluxbox / x11vnc / noVNC idempotently (safe on Codespaces re-attach/restart)
if ! pgrep -x Xvfb >/dev/null 2>&1; then
  rm -f /tmp/.X99-lock
  echo "[entrypoint] Starting Xvfb on ${DISPLAY} (${SCREEN_RES})..."
  Xvfb "${DISPLAY}" -screen 0 "${SCREEN_RES}" -ac +extension RANDR >/tmp/xvfb.log 2>&1 &
  sleep 1
fi

if ! pgrep -x fluxbox >/dev/null 2>&1; then
  echo "[entrypoint] Starting fluxbox window manager..."
  fluxbox >/tmp/fluxbox.log 2>&1 &
fi

# Synchronize X11 CUT_BUFFER0 (used by x11vnc/noVNC) with CLIPBOARD & PRIMARY (used by Chromium Ctrl+V)
if command -v autocutsel >/dev/null 2>&1 && ! pgrep -x autocutsel >/dev/null 2>&1; then
  echo "[entrypoint] Starting autocutsel for noVNC <-> Chromium clipboard sync..."
  autocutsel -fork >/tmp/autocutsel-clip.log 2>&1 || true
  autocutsel -selection PRIMARY -fork >/tmp/autocutsel-prim.log 2>&1 || true
fi

if ! pgrep -x x11vnc >/dev/null 2>&1; then
  echo "[entrypoint] Starting x11vnc on 127.0.0.1:5900..."
  x11vnc -display "${DISPLAY}" -forever -shared -nopw -localhost -xkb -rfbport 5900 >/tmp/x11vnc.log 2>&1 &
fi

if ! pgrep -f "websockify.*6080" >/dev/null 2>&1; then
  echo "[entrypoint] Starting noVNC websockify on 127.0.0.1:6080..."
  websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900 >/tmp/novnc.log 2>&1 &
fi

# When running from a Codespaces workspace checkout, ensure dependencies and dist/ are up to date
if [ "${APP_DIR}" != "/app" ]; then
  echo "[entrypoint] Using workspace directory: ${APP_DIR}"
  if [ ! -d "${APP_DIR}/node_modules" ]; then
    echo "[entrypoint] Installing workspace dependencies..."
    (cd "${APP_DIR}" && npm install)
  fi

  # Reuse prebuilt GTAI-1/vids-mcp from /app if available so startup stays fast
  if [ -z "${VIDS_MCP_DIR:-}" ] && [ ! -f "${APP_DIR}/vendor/vids-mcp/dist/index.js" ] && [ -f "/app/vendor/vids-mcp/dist/index.js" ]; then
    export VIDS_MCP_DIR="/app/vendor/vids-mcp"
  fi

  NEEDS_BUILD="0"
  if [ ! -f "${APP_DIR}/dist/server.js" ]; then
    NEEDS_BUILD="1"
  elif [ -n "$(find "${APP_DIR}/src" -type f -newer "${APP_DIR}/dist/server.js" 2>/dev/null | head -n 1)" ]; then
    NEEDS_BUILD="1"
  fi

  if [ "${NEEDS_BUILD}" = "1" ]; then
    echo "[entrypoint] Building latest TypeScript sources in ${APP_DIR}..."
    (cd "${APP_DIR}" && npm run build)
  fi
fi

# Ensure vids-mcp is built
VIDS_ENTRY="${VIDS_MCP_DIR:-${APP_DIR}/vendor/vids-mcp}/dist/index.js"
if [ ! -f "${VIDS_ENTRY}" ]; then
  echo "[entrypoint] Building GTAI-1/vids-mcp..."
  node "${APP_DIR}/scripts/setup-vids-mcp.mjs" --if-missing
fi

# In GitHub Codespaces, attempt to mark forwarded port Public so Gemini's server doesn't hit GitHub login (302)
if [ -n "${CODESPACE_NAME:-}" ] && command -v gh >/dev/null 2>&1; then
  (
    sleep 3
    echo "[entrypoint] Attempting to make Codespaces port ${PORT} public via gh CLI..."
    gh codespace ports visibility "${PORT}:public" -c "${CODESPACE_NAME}" >/tmp/gh-ports.log 2>&1 || true
  ) &
fi

echo "[entrypoint] Starting gemini-vids HTTPS MCP & Web Dashboard server (${APP_DIR}/dist/server.js) on port ${PORT}..."
cd "${APP_DIR}"
exec node "${APP_DIR}/dist/server.js"
