import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { SQL } from "bun";
import { Schema } from "effect";
import { assertProductionBountyConnectWebhookSecret } from "./bounty-connect-deploy-guard.ts";
import { deletePreviewBranch, ensurePreviewBranch } from "./preview-branch.ts";

const DeployEnv = Schema.Record(Schema.String, Schema.String);
const StackUrlRow = Schema.Array(Schema.Struct({ url: Schema.NullOr(Schema.String) }));

type EnvMap = typeof DeployEnv.Type;

const PREVIEW_STRIPPED_KEYS = new Set([
  "JUNKYARD_DEPLOY_ENV_JSON",
  "JUNKYARD_STRIPE_BILLING",
  "JUNKYARD_BOUNTY_STRIPE_CONNECT",
  "JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET",
  "JUNKYARD_PRODUCTION_WRITES",
  "PARALLEL_POLAR_SANDBOX_READ",
  "PARALLEL_POLAR_SANDBOX_WEBHOOK",
  "PARALLEL_POLAR_WEBHOOK_SECRET",
  "PLANETSCALE_PREVIEW_TOKEN",
  "ALERT_DELIVERY_MODE",
  "JUNKYARD_CUSTOMER_ALERTS_ENABLED",
  "PARALLEL_ALERT_TEST_INBOX_CRON_ENABLED",
  "JUNKYARD_TELEMETRY_ENABLED",
  "JUNKYARD_PRODUCTION_SENTRY_DSN",
  "JUNKYARD_PRODUCTION_POSTHOG_TOKEN",
  "JUNKYARD_PRODUCTION_POSTHOG_HOST",
  "JUNKYARD_EBAY_CAMPAIGN_ID",
  "RESEND_API_KEY",
  "NIGHTMAIL_API_KEY",
  "NIGHTMAIL_WEBHOOK_SECRET",
  "DISCORD_BOT_TOKEN",
  "POLAR_WEBHOOK_SECRET",
  "INGESTION_OPERATOR_KEY",
  "INGESTION_CONTAINER_SECRET",
  "INGESTION_ENABLED_SOURCES",
  "INGESTION_RECORDING_SOURCES",
  "INGESTION_RECORDINGS_URL",
  "BETTERSTACK_PROVIDERS",
  "BETTERSTACK_API_TOKEN",
  "BETTERSTACK_STATUS_PAGE_ID",
  "JUNKYARD_OPS_WEBHOOK_URL",
  "JUNKYARD_OPS_WEBHOOK_SECRET",
  "TURSO_DATABASE_URL",
  "TURSO_AUTH_TOKEN",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "BROWSERBASE_API_KEY",
  "HYPERBROWSER_API_KEY",
  "KERNEL_API_KEY",
  "INGESTION_PROXY_URL",
  "BOAT_API_KEY",
  "BOAT_READER_SANDBOX_ID",
  "BOAT_READER_TOKEN",
  "BLOB_READ_WRITE_TOKEN",
]);

const OPTIONAL_ENV_OVERRIDES = [
  "POLAR_WEBHOOK_SECRET",
  "KERNEL_API_KEY",
  "INGESTION_PROXY_URL",
  "BOAT_API_KEY",
  "BOAT_READER_SANDBOX_ID",
  "BOAT_READER_TOKEN",
  "JUNKYARD_STRIPE_BILLING",
  "JUNKYARD_BOUNTY_STRIPE_CONNECT",
  "JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET",
  "BETTERSTACK_PROVIDERS",
  "BETTERSTACK_API_TOKEN",
  "BETTERSTACK_STATUS_PAGE_ID",
  "JUNKYARD_OPS_WEBHOOK_URL",
  "JUNKYARD_OPS_WEBHOOK_SECRET",
  "NIGHTMAIL_API_KEY",
  "NIGHTMAIL_FROM_EMAIL",
  "NIGHTMAIL_BASE_URL",
  "NIGHTMAIL_WEBHOOK_SECRET",
  "JUNKYARD_EBAY_CAMPAIGN_ID",
  "INGESTION_RECORDING_SOURCES",
  "INGESTION_RECORDINGS_URL",
] as const;

const SENSITIVE_KEY =
  /(?:SECRET|TOKEN|PASSWORD|KEY|DATABASE_URL|PROXY_URL|DSN|BETTERSTACK_PROVIDERS|STRIPE_BILLING|STRIPE_CONNECT|OPS_WEBHOOK)/iu;

function loadDeployEnv(): EnvMap {
  const raw = process.env.JUNKYARD_DEPLOY_ENV_JSON;

  if (!raw) throw new Error("JUNKYARD_DEPLOY_ENV_JSON is required.");

  const parsed: unknown = JSON.parse(raw);
  const env = { ...Schema.decodeUnknownSync(DeployEnv)(parsed) };

  for (const key of OPTIONAL_ENV_OVERRIDES) {
    const override = process.env[key]?.trim();

    if (override) env[key] = override;
  }

  if (process.env.GITHUB_ACTIONS === "true") {
    for (const [key, value] of Object.entries(env)) {
      if (value.length >= 6 && SENSITIVE_KEY.test(key)) {
        process.stdout.write(`::add-mask::${value}\n`);
      }
    }
  }

  return Schema.decodeUnknownSync(DeployEnv)(env);
}

function runAlchemy(args: readonly string[], env: NodeJS.ProcessEnv, maxAttempts = 6) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = spawnSync("bunx", ["alchemy", ...args], {
      cwd: process.cwd(),
      env,
      stdio: "inherit",
    });

    if (result.status === 0) return;

    if (attempt < maxAttempts) {
      const waitSeconds = Math.min(attempt * 15, 45);
      process.stderr.write(
        `alchemy ${args.join(" ")} failed on attempt ${attempt}/${maxAttempts} (status ${result.status ?? 1}); retrying in ${waitSeconds}s...\n`,
      );
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitSeconds * 1000);
    } else {
      throw new Error(`alchemy ${args.join(" ")} exited with status ${result.status ?? 1}.`);
    }
  }
}

function previewEnv(base: EnvMap): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, ...base };

  for (const key of PREVIEW_STRIPPED_KEYS) delete out[key];

  out.PARALLEL_ALERT_TEST_INBOX_CRON_ENABLED = "false";
  out.JUNKYARD_TELEMETRY_ENABLED = "false";

  return out;
}

function writeGithubOutput(key: string, value: string) {
  const outputPath = process.env.GITHUB_OUTPUT;

  if (outputPath) appendFileSync(outputPath, `${key}=${value}\n`);
}

async function readStackMarketingUrl(databaseUrl: string, stage: string): Promise<string | null> {
  const sql = new SQL({ url: databaseUrl, max: 1 });

  try {
    const rows = Schema.decodeUnknownSync(StackUrlRow)(
      await sql`
        SELECT value->>'marketingUrl' AS url
        FROM alchemy_stack_output
        WHERE stack = 'junkyard-index-rewrite' AND stage = ${stage}
      `,
    );

    const url = rows[0]?.url;

    return url !== null && url !== undefined && url.startsWith("https://") ? url : null;
  } finally {
    await sql.close();
  }
}

const R2ListResponse = Schema.Struct({
  result: Schema.optionalKey(
    Schema.Struct({
      buckets: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
    }),
  ),
});

const R2ObjectsResponse = Schema.Struct({
  result: Schema.optionalKey(Schema.Array(Schema.Struct({ key: Schema.String }))),
});

async function cleanupPreviewBuckets(env: NodeJS.ProcessEnv, stage: string) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;

  if (!accountId || !token) return;

  const headers = { authorization: `Bearer ${token}` };
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets`;
  const listRes = await fetch(base, { headers });

  if (!listRes.ok) return;

  const decoded = Schema.decodeUnknownSync(R2ListResponse)(await listRes.json());
  const needle = `-${stage}-`;

  const targets = (decoded.result?.buckets ?? [])
    .map((bucket) => bucket.name)
    .filter((name) => name.startsWith("junkyard-index-rewrite-") && name.includes(needle));

  for (const bucketName of targets) {
    // Empty any uploaded dashboard assets from the preview bucket before deleting it.
    let cursor: string | undefined;

    for (let page = 0; page < 20; page += 1) {
      const objectsUrl = new URL(`${base}/${encodeURIComponent(bucketName)}/objects`);
      objectsUrl.searchParams.set("per_page", "100");

      if (cursor) objectsUrl.searchParams.set("cursor", cursor);

      const objRes = await fetch(objectsUrl, { headers });

      if (!objRes.ok) break;

      const objData = Schema.decodeUnknownSync(R2ObjectsResponse)(await objRes.json());
      const keys = (objData.result ?? []).map((item) => item.key);

      if (keys.length === 0) break;

      for (const key of keys) {
        await fetch(
          `${base}/${encodeURIComponent(bucketName)}/objects/${encodeURIComponent(key)}`,
          {
            method: "DELETE",
            headers,
          },
        );
      }

      if (keys.length < 100) break;
      cursor = keys[keys.length - 1];
    }

    const delRes = await fetch(`${base}/${encodeURIComponent(bucketName)}`, {
      method: "DELETE",
      headers,
    });

    process.stdout.write(`Preview R2 cleanup ${bucketName}: HTTP ${delRes.status}\n`);
  }
}

const [command, stageArg] = process.argv.slice(2);

/** Read by `src/site-snapshots/release.ts`. */
const SITE_RELEASE = String(Date.now());
const deployEnv = loadDeployEnv();

function buildProductionEnv(base: EnvMap): NodeJS.ProcessEnv {
  const releaseSha = process.env.GITHUB_SHA?.slice(0, 9);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...base,
    SITE_RELEASE,
    ...(releaseSha ? { JUNKYARD_TELEMETRY_RELEASE: releaseSha } : undefined),
  };

  for (const key of OPTIONAL_ENV_OVERRIDES) {
    if (!env[key]?.trim()) delete env[key];
  }

  delete env.JUNKYARD_DEPLOY_ENV_JSON;

  return env;
}

if (command === "deploy-production" || command === "deploy-site") {
  const env = buildProductionEnv(deployEnv);
  assertProductionBountyConnectWebhookSecret(env);
  runAlchemy(["deploy", "alchemy.run.ts", "--stage", "production", "--yes", "--no-input"], env);

  if (command === "deploy-production" && process.env.DEPLOY_INGESTION === "true") {
    delete env.JUNKYARD_STRIPE_BILLING;
    delete env.JUNKYARD_BOUNTY_STRIPE_CONNECT;
    delete env.JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET;
    runAlchemy(
      ["deploy", "alchemy.ingestion.ts", "--stage", "production", "--yes", "--no-input"],
      env,
    );
  }
} else if (command === "deploy-ingestion") {
  const env = buildProductionEnv(deployEnv);
  delete env.JUNKYARD_STRIPE_BILLING;
  delete env.JUNKYARD_BOUNTY_STRIPE_CONNECT;
  delete env.JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET;
  runAlchemy(
    ["deploy", "alchemy.ingestion.ts", "--stage", "production", "--yes", "--no-input"],
    env,
  );
} else if (command === "deploy-preview") {
  if (!stageArg || !/^pr-\d+$/u.test(stageArg)) {
    throw new Error(`Expected preview stage like pr-123, got: ${String(stageArg)}`);
  }

  const psToken = process.env.PLANETSCALE_PREVIEW_TOKEN?.trim();

  if (!psToken) {
    throw new Error(
      "PLANETSCALE_PREVIEW_TOKEN is required to provision an isolated preview database branch.",
    );
  }

  const branchCreds = await ensurePreviewBranch(psToken, stageArg);

  if (process.env.GITHUB_ACTIONS === "true") {
    process.stdout.write(`::add-mask::${branchCreds.password}\n`);
    process.stdout.write(`::add-mask::${branchCreds.migrationUrl}\n`);
  }

  if (branchCreds.user === deployEnv.PG_ORIGIN_USER) {
    throw new Error("Refusing preview deploy: branch role matched production PG_ORIGIN_USER.");
  }

  const migrateResult = spawnSync("bun", ["run", "migrate"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PG_MIGRATION_URL: branchCreds.migrationUrl,
    },
    stdio: "inherit",
  });

  if (migrateResult.status !== 0) {
    throw new Error(`Preview branch migration exited with status ${migrateResult.status ?? 1}.`);
  }

  const env: NodeJS.ProcessEnv = {
    ...previewEnv(deployEnv),
    SITE_RELEASE,
    PG_ORIGIN_HOST: branchCreds.host,
    PG_ORIGIN_DATABASE: branchCreds.database,
    PG_ORIGIN_USER: branchCreds.user,
    PG_ORIGIN_PASSWORD: branchCreds.password,
    JUNKYARD_PREVIEW_WRITES: "true",
  };

  runAlchemy(["deploy", "alchemy.run.ts", "--stage", stageArg, "--yes", "--no-input"], env);

  const dbUrl = env.ALCHEMY_STATE_DATABASE_URL;
  const marketingUrl = dbUrl ? await readStackMarketingUrl(dbUrl, stageArg) : null;

  if (!marketingUrl) {
    throw new Error(`Could not read marketingUrl output for preview stage ${stageArg}.`);
  }

  writeGithubOutput("preview_url", marketingUrl);
  process.stdout.write(`Preview URL (${stageArg}): ${marketingUrl}\n`);
} else if (command === "destroy-preview") {
  if (!stageArg || !/^pr-\d+$/u.test(stageArg)) {
    throw new Error(`Expected preview stage like pr-123, got: ${String(stageArg)}`);
  }

  const env = previewEnv(deployEnv);
  const psToken = process.env.PLANETSCALE_PREVIEW_TOKEN?.trim();
  let destroyError: unknown;

  try {
    runAlchemy(["destroy", "alchemy.run.ts", "--stage", stageArg, "--yes", "--no-input"], env);
  } catch (error) {
    destroyError = error;
  }

  try {
    await cleanupPreviewBuckets(env, stageArg);
  } catch (error) {
    if (!destroyError) destroyError = error;
  }

  if (psToken) {
    try {
      await deletePreviewBranch(psToken, stageArg);
    } catch (error) {
      if (!destroyError) destroyError = error;
    }
  }

  if (destroyError) throw destroyError;
} else {
  throw new Error(
    "Usage: bun scripts/ci-deploy.ts <deploy-production|deploy-site|deploy-ingestion|deploy-preview|destroy-preview> [pr-N]",
  );
}
