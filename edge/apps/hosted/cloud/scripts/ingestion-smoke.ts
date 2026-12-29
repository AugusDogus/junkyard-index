import { appendFileSync } from "node:fs";
import { Option, Schema } from "effect";
import { resolveDailyIngestionUrl, type DrainFetch } from "./ingestion-drain.ts";

export const DEFAULT_SMOKE_FETCH_TIMEOUT_MS = 120_000;
export const DEFAULT_SMOKE_MAX_ATTEMPTS = 2;
export const DEFAULT_SMOKE_RETRY_DELAY_MS = 5_000;

const DeployEnv = Schema.Record(Schema.String, Schema.String);

const SENSITIVE_KEY =
  /(?:SECRET|TOKEN|PASSWORD|KEY|DATABASE_URL|PROXY_URL|DSN|BETTERSTACK_PROVIDERS|STRIPE_BILLING|STRIPE_CONNECT|OPS_WEBHOOK)/iu;

const SmokeRunnerOutcomeSchema = Schema.Struct({
  ok: Schema.Boolean,
  source: Schema.NonEmptyString,
  slot: Schema.optionalKey(Schema.NonEmptyString),
  status: Schema.Number,
  elapsedMs: Schema.Number,
  chunkStatus: Schema.optionalKey(Schema.Literals(["paused", "complete", "failed"])),
  placement: Schema.optionalKey(Schema.String),
  cfRay: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});

const SmokeResponseSchema = Schema.Struct({
  ok: Schema.Boolean,
  day: Schema.NonEmptyString,
  container: SmokeRunnerOutcomeSchema,
  httpWorker: SmokeRunnerOutcomeSchema,
});

export type IngestionSmokeResponse = typeof SmokeResponseSchema.Type;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function loadSmokeEnv(): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  const raw = process.env.JUNKYARD_DEPLOY_ENV_JSON;

  if (raw) {
    const parsed: unknown = JSON.parse(raw);
    const decoded = Schema.decodeUnknownSync(DeployEnv)(parsed);

    for (const [key, value] of Object.entries(decoded)) {
      out[key] = value;

      if (process.env.GITHUB_ACTIONS === "true" && value.length >= 6 && SENSITIVE_KEY.test(key)) {
        process.stdout.write(`::add-mask::${value}\n`);
      }
    }
  }

  for (const key of [
    "DAILY_INGESTION_URL",
    "INGESTION_OPERATOR_KEY",
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN",
    "GITHUB_SHA",
    "GITHUB_STEP_SUMMARY",
  ]) {
    const override = process.env[key]?.trim();

    if (override) out[key] = override;
  }

  return Schema.decodeUnknownSync(DeployEnv)(out);
}

function isRetryableSmokeStatus(status: number): boolean {
  return status === 404 || status === 502 || status === 504;
}

function formatSummary(result: IngestionSmokeResponse, sha?: string): string {
  const shaSuffix = sha ? ` (\`${sha.slice(0, 9)}\`)` : "";

  const containerLine = `- Container DO (\`${result.container.slot ?? "smoke"}\` / \`${result.container.source}\`): \`HTTP ${result.container.status}\` (${result.container.elapsedMs}ms) ok=${String(result.container.ok)}${result.container.error ? ` error=${result.container.error}` : ""}`;

  const httpPlacement = result.httpWorker.placement
    ? ` placement=${result.httpWorker.placement}`
    : "";

  const httpLine = `- HTTP Worker (\`${result.httpWorker.source}\`): \`HTTP ${result.httpWorker.status}\` (${result.httpWorker.elapsedMs}ms)${httpPlacement} ok=${String(result.httpWorker.ok)}${result.httpWorker.error ? ` error=${result.httpWorker.error}` : ""}`;

  return [
    `### Ingestion Post-Deploy Smoke Check${shaSuffix}`,
    "",
    containerLine,
    httpLine,
    "",
  ].join("\n");
}

export async function runIngestionSmoke(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: DrainFetch;
  readonly fetchTimeoutMs?: number;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (message: string) => void;
  readonly writeSummary?: (markdown: string) => void;
}): Promise<IngestionSmokeResponse> {
  const env = options?.env ?? loadSmokeEnv();
  const fetchFn = options?.fetchFn ?? fetch;
  const fetchTimeoutMs = options?.fetchTimeoutMs ?? DEFAULT_SMOKE_FETCH_TIMEOUT_MS;
  const maxAttempts = Math.max(1, options?.maxAttempts ?? DEFAULT_SMOKE_MAX_ATTEMPTS);
  const retryDelayMs = Math.max(0, options?.retryDelayMs ?? DEFAULT_SMOKE_RETRY_DELAY_MS);
  const sleep = options?.sleep ?? defaultSleep;
  const log = options?.log ?? ((message: string) => process.stdout.write(`${message}\n`));
  const summaryPath = env.GITHUB_STEP_SUMMARY?.trim();

  const writeSummary =
    options?.writeSummary ??
    ((markdown: string) => {
      if (summaryPath) appendFileSync(summaryPath, markdown);
    });

  const operatorKey = env.INGESTION_OPERATOR_KEY?.trim();

  if (!operatorKey) {
    throw new Error("INGESTION_OPERATOR_KEY is required to run ingestion post-deploy smoke check.");
  }

  const baseUrl = await resolveDailyIngestionUrl(env, fetchFn, Math.min(fetchTimeoutMs, 15_000));
  const endpoint = `${baseUrl.replace(/\/+$/u, "")}/smoke`;

  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let response: Response;

    try {
      response = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${operatorKey}`,
          "content-type": "application/json",
        },
        body: "{}",
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      lastError = new Error(`Ingestion smoke request failed: ${detail}`);

      if (attempt < maxAttempts) {
        log(
          `Ingestion smoke attempt ${attempt}/${maxAttempts} failed (${detail}); retrying in ${retryDelayMs}ms.`,
        );
        await sleep(retryDelayMs);
        continue;
      }

      throw lastError;
    }

    const rawText = await response.text().catch(() => "");

    if (response.status !== 200) {
      const parsedFailure = (() => {
        try {
          return Schema.decodeUnknownOption(SmokeResponseSchema)(JSON.parse(rawText));
        } catch {
          return null;
        }
      })();

      if (parsedFailure !== null && Option.isSome(parsedFailure)) {
        const summary = formatSummary(parsedFailure.value, env.GITHUB_SHA);
        log(summary);
        writeSummary(summary);
      }

      lastError = new Error(
        `Ingestion post-deploy smoke check failed (HTTP ${response.status}): ${rawText.slice(0, 1000)}`,
      );

      if (attempt < maxAttempts && isRetryableSmokeStatus(response.status)) {
        log(
          `Ingestion smoke attempt ${attempt}/${maxAttempts} returned HTTP ${response.status}; retrying in ${retryDelayMs}ms.`,
        );
        await sleep(retryDelayMs);
        continue;
      }

      throw lastError;
    }

    const decoded = Schema.decodeUnknownSync(SmokeResponseSchema)(JSON.parse(rawText));
    const summary = formatSummary(decoded, env.GITHUB_SHA);
    log(summary);
    writeSummary(summary);

    if (!decoded.ok || !decoded.container.ok || !decoded.httpWorker.ok) {
      throw new Error(
        `Ingestion post-deploy smoke check reported unhealthy runner(s): container=${String(decoded.container.ok)} (${decoded.container.error ?? "ok"}), httpWorker=${String(decoded.httpWorker.ok)} (${decoded.httpWorker.error ?? "ok"})`,
      );
    }

    return decoded;
  }

  throw lastError ?? new Error("Ingestion post-deploy smoke check failed.");
}

if (import.meta.main) {
  await runIngestionSmoke();
}
