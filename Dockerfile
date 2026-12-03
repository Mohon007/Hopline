# syntax=docker/dockerfile:1.7
# One image for both processes:
#   API    : node dist/api/main.js     (default CMD; also serves the dashboard)
#   Worker : node dist/worker/main.js  (owns every WhatsApp connection)
ARG NODE_IMAGE=node:24-bookworm-slim

# ---- build dashboard + server ----
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund
COPY server/ server/
COPY web/ web/
RUN npm run build

# ---- production dependencies only (the dashboard has none at runtime) ----
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ---- runtime ----
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY server/package.json ./package.json
COPY server/migrations ./migrations
COPY --from=build /app/server/dist ./dist
COPY --from=build /app/web/dist ./public
USER node
EXPOSE 8080
STOPSIGNAL SIGTERM
CMD ["node", "dist/api/main.js"]
