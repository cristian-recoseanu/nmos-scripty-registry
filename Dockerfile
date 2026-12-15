FROM node:26-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:26-alpine AS runtime

WORKDIR /app
ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
# Vendored IS-04 JSON schemas, read at runtime for registration validation
COPY schemas ./schemas

# Run as the unprivileged user that ships with the node image.
USER node

EXPOSE 8080

# Liveness: the HTTP server answers. (busybox wget; there is no curl in the alpine image.)
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-8080}/healthz" || exit 1

CMD ["node", "dist/server.js"]
