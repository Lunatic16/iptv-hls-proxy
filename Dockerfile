# Runtime image — no build step exists (plain Node + static files).
FROM node:24-alpine

ENV NODE_ENV=production \
    PORT=7000

WORKDIR /app

# Install production dependencies first so Docker can cache the layer.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# App code (lib/ + public/ + server.js is all the runtime needs).
COPY server.js ./
COPY lib ./lib
COPY public ./public

# Drop root: the server only needs to bind a port and write wasm temp files to /tmp.
USER node

EXPOSE 7000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" | grep -q '"ok":true' || exit 1

CMD ["node", "server.js"]
