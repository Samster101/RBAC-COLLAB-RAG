FROM node:22-slim AS base
LABEL org.opencontainers.image.source="https://github.com/docmost/docmost"

RUN npm install -g pnpm@10.4.0

# Seed pnpm store from official image — prod deps already cached, only dev deps download
FROM docmost/docmost:latest AS upstream

FROM base AS builder

WORKDIR /app

# Pre-populate pnpm store with prod packages from official image
COPY --from=upstream /home/node/.local/share/pnpm /root/.local/share/pnpm

# Copy dependency manifests first — install layer only re-runs if lockfile changes
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc nx.json ./
COPY apps/server/package.json ./apps/server/package.json
COPY apps/client/package.json ./apps/client/package.json
COPY packages/editor-ext/package.json ./packages/editor-ext/package.json
COPY patches ./patches

# Cache mount + pre-seeded store = only dev deps hit the network
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

COPY . .

RUN pnpm build

# Materialize a real (non-symlinked) production node_modules for the server from
# OUR lockfile. The pinned upstream base image is older and lacks some of our
# prod deps (e.g. @react-email/components), so we can't rely on its node_modules.
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm --filter=./apps/server deploy --legacy --prod /prod-server

# Use official image as runtime — keep its entrypoint and base prod deps.
FROM docmost/docmost:latest

# Docker COPY merges directories, so clear upstream compiled assets before
# overlaying our build. Migration history compatibility is handled in the server
# migration provider so it does not depend on whichever upstream `latest` image
# was pulled during this build.
USER root
RUN rm -rf /app/apps/server/dist /app/apps/client/dist /app/packages/editor-ext/dist

# Overlay our custom compiled dist on top of the official image. The image runs
# as user `node` (uid 1000) and rewrites client/dist/index.html at startup for
# runtime config injection, so these must be owned by node (not root).
COPY --from=builder --chown=node:node /app/apps/server/dist /app/apps/server/dist
COPY --from=builder --chown=node:node /app/apps/client/dist /app/apps/client/dist
COPY --from=builder --chown=node:node /app/packages/editor-ext/dist /app/packages/editor-ext/dist

# Overlay our production node_modules at the server scope. Node resolves these
# first (for deps we added), falling back to the image's /app/node_modules.
COPY --from=builder --chown=node:node /prod-server/node_modules /app/apps/server/node_modules

USER node
