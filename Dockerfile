# syntax=docker/dockerfile:1

FROM node:20-bookworm-slim AS deps

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:20-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    fonts-dejavu-core \
    python3 \
    python3-pip \
    python3-venv \
  && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/venv \
  && /opt/venv/bin/pip install --no-cache-dir --upgrade pip \
  && /opt/venv/bin/pip install --no-cache-dir faster-whisper yt-dlp

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY .env.example ./

ENV NODE_ENV=production \
    PORT=3470 \
    VOD_DATA_DIR=/data \
    VOD_DIR=/vods \
    VOD_PYTHON=/opt/venv/bin/python \
    WHISPER_MODEL=small \
    WHISPER_LANGUAGE=pt

RUN mkdir -p /data /vods/baixados /vods/clipes

VOLUME ["/data", "/vods"]
EXPOSE 3470

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3470) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
