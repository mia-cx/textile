# Staging's storage Worker (packages/storage): the code production deploys, run by wrangler's local runtime (Miniflare
# and workerd), with its D1 and Durable Object kept under /data. Mount a persistent volume there. STORAGE_SECRET comes
# from the environment; bot hosts reach the Worker on port 8789. See apps/docs/content/operating.md.
FROM node:24.22.1-bookworm-slim

# workerd refuses to start without the system CA bundle.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable

ENV CI=true
ENV WRANGLER_SEND_METRICS=false
# Let wrangler read STORAGE_SECRET from the environment, as it reads .dev.vars.
ENV CLOUDFLARE_INCLUDE_PROCESS_ENV=true

WORKDIR /src

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY patches ./patches
COPY tsconfig.base.json ./
COPY packages/storage ./packages/storage

# wrangler writes its scratch files beside the code.
RUN pnpm install --frozen-lockfile --filter @textile/storage... \
  && mkdir /data && chown -R node:node /data /src/packages/storage

USER node
WORKDIR /src/packages/storage
VOLUME /data
EXPOSE 8789
# Pending migrations apply before the Worker starts. wrangler runs straight from node_modules: through pnpm, corepack
# would download pnpm into the node user's home on every start.
CMD ["sh", "-c", "node_modules/.bin/wrangler d1 migrations apply textile-storage --local --persist-to /data && exec node_modules/.bin/wrangler dev --ip 0.0.0.0 --port 8789 --persist-to /data --no-show-interactive-dev-session"]
