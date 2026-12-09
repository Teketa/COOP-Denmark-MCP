FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
LABEL org.opencontainers.image.source="https://github.com/Teketa/COOP-Denmark-MCP" \
      org.opencontainers.image.description="MCP server for COOP Denmark discounts"
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    COOP_TOKEN_FILE=/data/tokens.json \
    MCP_STATE_FILE=/data/oauth-state.json

COPY package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

RUN mkdir -p /data && chown -R node:node /data
USER node

VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/http.js"]
