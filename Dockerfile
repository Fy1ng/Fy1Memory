FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY assets ./assets
COPY hooks.json mcp_config.json plugin.json server.json glama.json ./
COPY lib ./lib
COPY rules ./rules
COPY scripts ./scripts
COPY sidecars ./sidecars
COPY skills ./skills

ENV NODE_ENV=production
ENV FY1_MEMORY_DATA_DIR=/data
VOLUME ["/data"]

CMD ["node", "--no-warnings", "scripts/mcp-server.mjs"]
