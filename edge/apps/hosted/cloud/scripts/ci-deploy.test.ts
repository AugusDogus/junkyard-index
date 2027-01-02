import { describe, expect, test } from "bun:test";
import { buildProductionEnv, previewEnv, RETIRED_LEGACY_ENV_KEYS } from "./ci-deploy.ts";

const LEGACY_SECRET_FIXTURES = {
  TURSO_DATABASE_URL: "libsql://retired.turso.io",
  TURSO_AUTH_TOKEN: "retired-turso-token",
  UPSTASH_REDIS_REST_URL: "https://retired.upstash.io",
  UPSTASH_REDIS_REST_TOKEN: "retired-upstash-token",
  BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_retired",
} as const;

describe("ci-deploy environment sanitization", () => {
  test("buildProductionEnv strips retired legacy secrets from deploy JSON and ambient env", () => {
    const env = buildProductionEnv(
      {
        PG_ORIGIN_HOST: "pg.example.internal",
        PARALLEL_ORACLE_KEY: "oracle-live-key",
        INGESTION_CONTAINER_SECRET: "container-live-secret",
        ...LEGACY_SECRET_FIXTURES,
      },
      {
        processEnv: {
          GITHUB_SHA: "abcdef1234567890",
          JUNKYARD_DEPLOY_ENV_JSON: '{"secret":"must-not-leak"}',
          ...LEGACY_SECRET_FIXTURES,
        },
        siteRelease: "1735500000000",
      },
    );

    expect(env.PG_ORIGIN_HOST).toBe("pg.example.internal");
    expect(env.PARALLEL_ORACLE_KEY).toBe("oracle-live-key");
    expect(env.INGESTION_CONTAINER_SECRET).toBe("container-live-secret");
    expect(env.SITE_RELEASE).toBe("1735500000000");
    expect(env.JUNKYARD_TELEMETRY_RELEASE).toBe("abcdef123");
    expect("JUNKYARD_DEPLOY_ENV_JSON" in env).toBe(false);

    for (const key of RETIRED_LEGACY_ENV_KEYS) {
      expect(key in env).toBe(false);
    }
  });

  test("previewEnv strips retired legacy secrets and production-only keys", () => {
    const env = previewEnv(
      {
        CLOUDFLARE_ACCOUNT_ID: "cf-account",
        INGESTION_CONTAINER_SECRET: "container-live-secret",
        TINYFISH_API_KEY: "tinyfish-live-key",
        ...LEGACY_SECRET_FIXTURES,
      },
      {
        JUNKYARD_DEPLOY_ENV_JSON: '{"secret":"must-not-leak"}',
        TINYFISH_API_KEY: "tinyfish-live-key",
        ...LEGACY_SECRET_FIXTURES,
      },
    );

    expect(env.CLOUDFLARE_ACCOUNT_ID).toBe("cf-account");
    expect(env.PARALLEL_ALERT_TEST_INBOX_CRON_ENABLED).toBe("false");
    expect(env.JUNKYARD_TELEMETRY_ENABLED).toBe("false");
    expect("INGESTION_CONTAINER_SECRET" in env).toBe(false);
    expect("TINYFISH_API_KEY" in env).toBe(false);
    expect("JUNKYARD_DEPLOY_ENV_JSON" in env).toBe(false);

    for (const key of RETIRED_LEGACY_ENV_KEYS) {
      expect(key in env).toBe(false);
    }
  });
});

describe("ci-deploy proxy setting", () => {
  const proxy = "http://user:pass@proxy.test:1000";

  const built = (base: Record<string, string>, ambient?: string) =>
    buildProductionEnv(base, { processEnv: { INGESTION_PROXY_URL: ambient } }).INGESTION_PROXY_URL;

  test.each(["", "   "])("keeps a blank value %j from the deploy JSON", (value) => {
    expect(built({ INGESTION_PROXY_URL: value }, "")).toBe(value);
  });

  test("keeps a whitespace-only secret, and reads an empty one as unset", () => {
    expect(built({}, "  ")).toBe("  ");
    expect(built({}, "")).toBeUndefined();
    expect(built({})).toBeUndefined();
    expect(built({ INGESTION_PROXY_URL: proxy }, "")).toBe(proxy);
  });
});
