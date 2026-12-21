FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm ci --no-audit --no-fund && npm run build

FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    ffmpeg \
    fonts-noto-cjk \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=build /app/dist ./dist
COPY package.json README.md CHANGELOG.md LICENSE ./

ENV NODE_ENV=production \
    VIDEO_MCP_CONTAINER=1 \
    CHROME_PATH=/usr/bin/chromium \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    VIDEO_MCP_OUTPUT_DIR=/data/renders \
    VIDEO_MCP_WORK_DIR=/data/work \
    VIDEO_MCP_HTTP_HOST=0.0.0.0 \
    VIDEO_MCP_HTTP_PORT=3001

RUN mkdir -p /data/renders /data/work
VOLUME ["/data"]

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3001/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node","dist/index.js","--http","--host","0.0.0.0","--port","3001"]
