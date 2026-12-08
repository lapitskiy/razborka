FROM node:20-alpine AS dependencies
WORKDIR /app
COPY apps/frontend/package.json apps/frontend/package-lock.json ./
RUN npm ci

FROM dependencies AS dev
ENV HOSTNAME=0.0.0.0 PORT=3000
COPY --chown=node:node apps/frontend/ ./
RUN mkdir -p .next && chown -R node:node /app
USER node
CMD ["npm", "run", "dev"]

FROM dependencies AS builder
ENV NEXT_TELEMETRY_DISABLED=1
COPY apps/frontend/ ./
RUN npm run build

FROM node:20-alpine AS production
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
WORKDIR /app
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
USER node
EXPOSE 3000
CMD ["node", "server.js"]
