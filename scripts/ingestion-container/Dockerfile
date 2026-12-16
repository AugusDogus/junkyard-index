FROM mirror.gcr.io/oven/bun:1.4.4-slim@sha256:13b43f8bb2c63f5d89c56205c4279b85620363296a00ada33ff7ad568f3688e7
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY tsconfig.json schema.ts ./
COPY src ./src
COPY scripts/ingestion-container ./scripts/ingestion-container

ENV SKIP_ENV_VALIDATION=1
ENV PORT=8080

USER bun
EXPOSE 8080
ENTRYPOINT ["bun", "run", "/app/scripts/ingestion-container/server.ts"]
