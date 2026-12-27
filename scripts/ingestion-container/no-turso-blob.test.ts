import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

test("durable-source-fetch, container handler, and HTTP worker boot and run chunks with TURSO_*, BLOB_READ_WRITE_TOKEN, and UPSTASH_* completely unset", () => {
  const probe = `
    import { createIngestionContainerHandler } from "./scripts/ingestion-container/server";
    import { loadOptionalLegacyDb } from "./src/server/ingestion/runtime";
    import { loadConfiguredRow52YardExclusionIds, DEFAULT_ROW52_EXCLUDED_LOCATION_IDS } from "./src/server/ingestion/row52-yard-exclusion";
    import { Database } from "./src/server/ingestion/context";
    import { Effect, Layer } from "effect";

    for (const key of [
      "TURSO_DATABASE_URL",
      "TURSO_AUTH_TOKEN",
      "BLOB_READ_WRITE_TOKEN",
      "UPSTASH_REDIS_REST_URL",
      "UPSTASH_REDIS_REST_TOKEN",
    ]) {
      if (process.env[key]) throw new Error("Legacy env still set: " + key);
    }

    const legacyDb = await loadOptionalLegacyDb();
    if (legacyDb !== null) throw new Error("Expected null legacy DB when TURSO_DATABASE_URL is unset");

    const row52Excluded = await Effect.runPromise(
      loadConfiguredRow52YardExclusionIds().pipe(Effect.provide(Layer.succeed(Database, null))),
    );
    if (row52Excluded.size !== DEFAULT_ROW52_EXCLUDED_LOCATION_IDS.size || !row52Excluded.has(83)) {
      throw new Error("Expected static Row52 exclusion {83}");
    }

    const handler = createIngestionContainerHandler({
      secret: "probe-secret",
      fetcher: async (cursor) => ({
        source: cursor.source,
        status: "complete",
        cursor,
        pagesProcessed: 1,
        vehiclesProcessed: 0,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        vehicles: [],
        yards: [],
        observedVins: [],
        errors: [],
      }),
    });

    const health = await handler(new Request("http://container/health"));
    if (health.status !== 200) throw new Error("Health check failed: " + health.status);

    const chunk = await handler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: {
          authorization: "Bearer probe-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "autorecycler",
          day: "2026-12-27",
          runId: "probe-no-turso-upstash",
          sourceContext: { data: { kind: "autorecycler", orgs: [] } },
        }),
      }),
    );
    if (chunk.status !== 200) throw new Error("Chunk request failed: " + chunk.status);
    console.log("NO_TURSO_UPSTASH_OK");
  `;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SKIP_ENV_VALIDATION: "1",
  };
  delete env.TURSO_DATABASE_URL;
  delete env.TURSO_AUTH_TOKEN;
  delete env.BLOB_READ_WRITE_TOKEN;
  delete env.UPSTASH_REDIS_REST_URL;
  delete env.UPSTASH_REDIS_REST_TOKEN;

  const result = spawnSync("bun", ["-e", probe], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
  });

  if (result.status !== 0) {
    throw new Error(
      `Subprocess failed (exit ${result.status}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }
  expect(result.stdout).toContain("NO_TURSO_UPSTASH_OK");
});
