FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:99 \
    PORT=8080 \
    DATA_DIR=/data \
    AUTH_MODE=oauth \
    NOVNC_TARGET=http://127.0.0.1:6080 \
    VIDS_MCP_CHROME=/usr/bin/chromium

# Install Chromium, FFmpeg, virtual display (Xvfb), noVNC for browser-based Google login, and CJK fonts
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    ffmpeg \
    chromium \
    xvfb \
    fluxbox \
    x11vnc \
    novnc \
    websockify \
    autocutsel \
    xclip \
    xdotool \
    fonts-noto-cjk \
    fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

# Install cloudflared (multi-arch) for optional 1-click Cloudflare HTTPS Tunnel (standard HTTPS Streamable HTTP MCP)
RUN ARCH="$(dpkg --print-architecture)" \
    && case "${ARCH}" in \
      amd64|arm64) CF_ARCH="${ARCH}" ;; \
      *) CF_ARCH="amd64" ;; \
    esac \
    && curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${CF_ARCH}" -o /usr/local/bin/cloudflared \
    && chmod +x /usr/local/bin/cloudflared \
    && cloudflared --version

WORKDIR /app

# Install gemini-vids dependencies
COPY package.json package-lock.json* ./
RUN npm install

# Copy source & scripts
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
COPY public ./public
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

# Automatically clone & build GTAI-1/vids-mcp, then build gemini-vids
RUN npm run setup:vids && npm run build

RUN mkdir -p /data

EXPOSE 8080

VOLUME ["/data"]

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
