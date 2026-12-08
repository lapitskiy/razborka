# syntax=docker/dockerfile:1

# The only dependency is `pg` (billing ledger); the lockfile pins it.
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    GATEWAY_HOST=0.0.0.0 \
    GATEWAY_PORT=8080 \
    GATEWAY_CONFIG_FILE=/data/config.json

WORKDIR /app

# /data holds the provider registry (no secrets). Created here, owned by the
# runtime user, so a named volume mounted on it starts out writable.
RUN mkdir -p /data && chown node:node /data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && chown -R node:node /app

COPY --chown=node:node server.mjs config.mjs cbr-rate.mjs upstream.mjs check.mjs billing.mjs ledger-pg.mjs support-pg.mjs blog.mjs yookassa.mjs ratelimit.mjs smart-classify.mjs human-done.mjs leaked-tool.mjs pipeline-log.mjs role-prompt.mjs secret-mask.mjs step-nudge.mjs context-compress.mjs short-answer.mjs ./
COPY --chown=node:node test ./test

USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.mjs"]
