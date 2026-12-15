#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:99}"
SCREEN_RES="${SCREEN_RES:-1280x800x24}"
DATA_DIR="${DATA_DIR:-/data}"
mkdir -p "${DATA_DIR}/chrome-profile" "${DATA_DIR}/vids-home" "${DATA_DIR}/vids-out"

# Clean stale Xvfb lock if container restarted
rm -f /tmp/.X99-lock

echo "[entrypoint] Starting Xvfb on ${DISPLAY} (${SCREEN_RES})..."
Xvfb "${DISPLAY}" -screen 0 "${SCREEN_RES}" -ac +extension RANDR >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!

sleep 1

echo "[entrypoint] Starting fluxbox window manager..."
fluxbox >/tmp/fluxbox.log 2>&1 &

echo "[entrypoint] Starting x11vnc on 127.0.0.1:5900..."
x11vnc -display "${DISPLAY}" -forever -shared -nopw -localhost -rfbport 5900 >/tmp/x11vnc.log 2>&1 &

echo "[entrypoint] Starting noVNC websockify on 127.0.0.1:6080..."
websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900 >/tmp/novnc.log 2>&1 &

# Ensure vids-mcp is built if volume/mount overwrote vendor
if [ ! -f "/app/vendor/vids-mcp/dist/index.js" ]; then
  echo "[entrypoint] Building GTAI-1/vids-mcp..."
  node /app/scripts/setup-vids-mcp.mjs --if-missing
fi

echo "[entrypoint] Starting gemini-vids HTTPS MCP & Web Dashboard server on port ${PORT:-8080}..."
exec node /app/dist/server.js
