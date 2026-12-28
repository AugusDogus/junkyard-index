FROM mirror.gcr.io/oven/bun:1.4.4-slim@sha256:13b43f8bb2c63f5d89c56205c4279b85620363296a00ada33ff7ad568f3688e7 AS builder
WORKDIR /build

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY tsconfig.json schema.ts ./
COPY src ./src
COPY edge/packages/inventory/src/shared-upstream-servers.ts ./edge/packages/inventory/src/shared-upstream-servers.ts
COPY edge/packages/inventory/src/vehicle-key.ts ./edge/packages/inventory/src/vehicle-key.ts
COPY scripts/ingestion-container ./scripts/ingestion-container

# Bundle server + lazy connector chunks (~14 MB) and install only the 4 native
# / runtime externals (~40 MB) so the unpacked image fits comfortably inside
# Cloudflare Containers' basic tier (4 GB disk limit).
RUN bun run scripts/ingestion-container/build.ts /out \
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
