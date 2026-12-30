import { appendFileSync } from "node:fs";
import { Schema } from "effect";
import { loadDrainEnv, resolveDailyIngestionUrl, type DrainFetch } from "./ingestion-drain.ts";

export const DEFAULT_SMOKE_MAX_ATTEMPTS = 3;
export const DEFAULT_SMOKE_RETRY_DELAY_MS = 15_000;

const Runner = Schema.Struct({
  ok: Schema.Boolean,
  source: Schema.NonEmptyString,
  slot: Schema.optionalKey(Schema.NonEmptyString),
  status: Schema.Number,
  elapsedMs: Schema.Number,
  placement: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});

const SmokeResponse = Schema.Struct({
  ok: Schema.Boolean,
  day: Schema.NonEmptyString,
  container: Runner,
  httpWorker: Runner,
  saveWorker: Runner,
});

const RETRYABLE = new Set([404, 502, 503, 504]);

const line = (name: string, r: typeof Runner.Type) =>
  `- ${name} (\`${r.slot ? `${r.slot}\` / \`` : ""}${r.source}\`): \`HTTP ${r.status}\` (${r.elapsedMs}ms)${r.placement ? ` placement=${r.placement}` : ""} ok=${String(r.ok)}${r.error ? ` error=${r.error}` : ""}`;

export async function runIngestionSmoke(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: DrainFetch;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (message: string) => void;
  readonly writeSummary?: (markdown: string) => void;
}) {
  const env = options?.env ?? loadDrainEnv();
  const fetchFn = options?.fetchFn ?? fetch;
  const maxAttempts = Math.max(1, options?.maxAttempts ?? DEFAULT_SMOKE_MAX_ATTEMPTS);
  const retryDelayMs = Math.max(0, options?.retryDelayMs ?? DEFAULT_SMOKE_RETRY_DELAY_MS);
  const sleep = options?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = options?.log ?? ((m: string) => process.stdout.write(`${m}\n`));
  const summaryPath = env.GITHUB_STEP_SUMMARY?.trim();
  const operatorKey = env.INGESTION_OPERATOR_KEY?.trim();

  if (!operatorKey) throw new Error("INGESTION_OPERATOR_KEY is required for ingestion smoke.");

  const baseUrl = await resolveDailyIngestionUrl(env, fetchFn, 15_000);
  const endpoint = `${baseUrl.replace(/\/+$/u, "")}/smoke`;

  const report = (res: typeof SmokeResponse.Type) => {
    const sha = env.GITHUB_SHA ? ` (\`${env.GITHUB_SHA.slice(0, 9)}\`)` : "";
    const md = `### Ingestion Post-Deploy Smoke Check${sha}\n\n${line("Container DO", res.container)}\n${line("HTTP Worker", res.httpWorker)}\n${line("Save Worker", res.saveWorker)}\n`;
    log(md);

    if (options?.writeSummary) options.writeSummary(md);
    else if (summaryPath) appendFileSync(summaryPath, md);
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let res: Response;

    try {
      res = await fetchFn(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${operatorKey}` },
        signal: AbortSignal.timeout(120_000),
      });
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);

      if (attempt === maxAttempts) throw new Error(`Ingestion smoke request failed: ${detail}`);

      log(`Smoke attempt ${attempt}/${maxAttempts} failed (${detail}); retrying.`);
      await sleep(retryDelayMs);
      continue;
    }

    const raw = await res.text().catch(() => "");

    if (res.status !== 200) {
      if (attempt < maxAttempts && RETRYABLE.has(res.status)) {
        log(`Smoke attempt ${attempt}/${maxAttempts} returned HTTP ${res.status}; retrying.`);
        await sleep(retryDelayMs);
        continue;
      }

      try {
        report(Schema.decodeUnknownSync(SmokeResponse)(JSON.parse(raw)));
      } catch {}

      throw new Error(
        `Ingestion post-deploy smoke failed (HTTP ${res.status}): ${raw.slice(0, 1000)}`,
      );
    }

    const decoded = Schema.decodeUnknownSync(SmokeResponse)(JSON.parse(raw));
    report(decoded);

    if (!decoded.ok || !decoded.container.ok || !decoded.httpWorker.ok || !decoded.saveWorker.ok) {
      throw new Error(`Ingestion smoke reported unhealthy runner(s): ${raw.slice(0, 500)}`);
    }

    return decoded;
  }

  throw new Error("Ingestion post-deploy smoke failed.");
}

if (import.meta.main) await runIngestionSmoke();
