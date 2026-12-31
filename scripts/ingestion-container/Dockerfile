FROM mirror.gcr.io/oven/bun:1.4.4-slim@sha256:13b43f8bb2c63f5d89c56205c4279b85620363296a00ada33ff7ad568f3688e7 AS builder
WORKDIR /build

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY edge/package.json edge/bun.lock ./edge/
COPY edge/patches ./edge/patches
COPY edge/apps/marketing/package.json ./edge/apps/marketing/package.json
COPY edge/apps/hosted/cloud/package.json ./edge/apps/hosted/cloud/package.json
COPY edge/apps/hosted/cloud/web/package.json ./edge/apps/hosted/cloud/web/package.json
COPY edge/packages/crawlers/package.json ./edge/packages/crawlers/package.json
COPY edge/packages/email/package.json ./edge/packages/email/package.json
COPY edge/packages/inventory/package.json ./edge/packages/inventory/package.json
COPY edge/packages/oracles/package.json ./edge/packages/oracles/package.json
COPY edge/packages/search/package.json ./edge/packages/search/package.json
RUN cd edge && bun install --frozen-lockfile --ignore-scripts --production

COPY tsconfig.json schema.ts ./
COPY src ./src
COPY scripts/ingestion-container ./scripts/ingestion-container
COPY edge/packages/inventory ./edge/packages/inventory
COPY edge/packages/crawlers ./edge/packages/crawlers
COPY edge/apps/hosted/cloud/src/ingestion ./edge/apps/hosted/cloud/src/ingestion
COPY edge/apps/hosted/cloud/src/publication ./edge/apps/hosted/cloud/src/publication
COPY edge/apps/hosted/cloud/scripts/build-engine-container-runner.ts ./edge/apps/hosted/cloud/scripts/build-engine-container-runner.ts

# Bundle server + lazy connector chunks (~14 MB) plus the self-contained
# Effect-v4 container engine runner (~1 MB), and install only the 4 native /
# runtime externals (~40 MB) so the unpacked image fits comfortably inside
# Cloudflare Containers' basic tier (4 GB disk limit).
RUN bun run scripts/ingestion-container/build.ts /out \
  && bun run edge/apps/hosted/cloud/scripts/build-engine-container-runner.ts /out/dist/engine-container-runner.js \
  && cd /out \
  && bun install --production

FROM mirror.gcr.io/oven/bun:1.4.4-slim@sha256:13b43f8bb2c63f5d89c56205c4279b85620363296a00ada33ff7ad568f3688e7
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*

COPY --from=builder --chown=bun:bun /out /app

ENV SKIP_ENV_VALIDATION=1
ENV PORT=8080

USER bun
EXPOSE 8080
ENTRYPOINT ["bun", "run", "/app/dist/server.js"]
