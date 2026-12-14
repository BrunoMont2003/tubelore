# Builds the gateway (runtime target `gateway`) and the web bundle served by Caddy (`web`).
FROM node:24-slim AS build
RUN npm install --global pnpm@11
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/gateway/package.json apps/gateway/package.json
COPY apps/web/package.json apps/web/package.json
RUN pnpm install --frozen-lockfile
COPY apps apps
RUN pnpm --filter @tubelore/gateway build && pnpm --filter @tubelore/web build

FROM node:24-slim AS gateway
RUN npm install --global pnpm@11
WORKDIR /repo
ENV NODE_ENV=production
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/gateway/package.json apps/gateway/package.json
RUN pnpm install --frozen-lockfile --prod --filter @tubelore/gateway
COPY --from=build /repo/apps/gateway/dist apps/gateway/dist
USER node
WORKDIR /repo/apps/gateway
CMD ["node", "dist/index.js"]

FROM caddy:2 AS web
COPY --from=build /repo/apps/web/dist /srv/web
COPY infra/Caddyfile /etc/caddy/Caddyfile
