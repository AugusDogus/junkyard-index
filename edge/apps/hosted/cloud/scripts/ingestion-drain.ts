import { Schema } from "effect";
import { OPS_WEBHOOK_SIGNATURE_HEADER, signOpsWebhookBody } from "../src/telemetry/ops-webhook.ts";

export const DEFAULT_DRAIN_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_DRAIN_WAIT_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_DRAIN_POLL_INTERVAL_MS = 5 * 1000;
export const DEFAULT_DRAIN_FETCH_TIMEOUT_MS = 15 * 1000;
const DAILY_INGESTION_WORKER_NAME = "junkyard-index-daily-ingestion";
const OPS_WEBHOOK_EVENT = "deploy.ingestion_drain_warning";

const DeployEnv = Schema.Record(Schema.String, Schema.String);

type DrainEnv = typeof DeployEnv.Type;

const SENSITIVE_KEY =
  /(?:SECRET|TOKEN|PASSWORD|KEY|DATABASE_URL|PROXY_URL|DSN|BETTERSTACK_PROVIDERS|STRIPE_BILLING|STRIPE_CONNECT|OPS_WEBHOOK)/iu;

const SubdomainResponse = Schema.Struct({
  result: Schema.Struct({
    subdomain: Schema.NonEmptyString,
  }),
});

const DrainPostResponse = Schema.Struct({
  draining: Schema.Boolean,
  drainUntil: Schema.NullOr(Schema.Number),
  activePasses: Schema.Array(Schema.String),
  activeOperatorPass: Schema.optionalKey(Schema.NullOr(Schema.String)),
  activeSources: Schema.Array(Schema.String),
});

const DrainClearResponse = Schema.Struct({
  draining: Schema.Boolean,
  drainUntil: Schema.NullOr(Schema.Number),
  resumedPasses: Schema.optionalKey(Schema.Array(Schema.String)),
  activePasses: Schema.optionalKey(Schema.Array(Schema.String)),
  activeSources: Schema.optionalKey(Schema.Array(Schema.String)),
});

const StatusDrainResponse = Schema.Struct({
  drain: Schema.Struct({
    active: Schema.Boolean,
    drainUntil: Schema.NullOr(Schema.Number),
    activeSources: Schema.Array(Schema.String),
    activeOperatorPass: Schema.NullOr(Schema.String),
  }),
});

type DrainWarningPhase = "config" | "resolve_url" | "drain_request" | "clear_request";

interface OpsWebhookConfig {
  readonly url: string;
  readonly secret: string;
}

interface DrainWarningOutcome {
  readonly outcome: "warning";
  readonly phase: DrainWarningPhase;
  readonly error: string;
  readonly status?: number;
}

export type DrainWaitResult =
  | {
      readonly outcome: "idle";
      readonly drainUntil: number | null;
      readonly polls: number;
      readonly elapsedMs: number;
    }
  | {
      readonly outcome: "timed_out";
      readonly drainUntil: number | null;
      readonly activeOperatorPass: string | null;
      readonly activeSources: readonly string[];
      readonly polls: number;
      readonly elapsedMs: number;
    }
  | {
      readonly outcome: "unsupported_pre_drain";
    }
  | DrainWarningOutcome;

export type DrainClearOutcome =
  | {
      readonly outcome: "cleared";
      readonly resumedPasses: readonly string[];
    }
  | {
      readonly outcome: "unsupported_pre_drain";
    }
  | DrainWarningOutcome;

export type DrainFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface DrainClientDeps {
  readonly baseUrl: string;
  readonly operatorKey: string;
  readonly fetchFn?: DrainFetch;
  readonly webhookFetchFn?: DrainFetch;
  readonly opsWebhook?: OpsWebhookConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchTimeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (message: string) => void;
  readonly warn?: (message: string) => void;
}

interface DrainWarningPayload {
  readonly command: "drain" | "clear";
  readonly phase: DrainWarningPhase;
  readonly error: string;
  readonly status?: number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function formatError(error: Error): string {
  if (error.name && error.name !== "Error" && !error.message.includes(error.name)) {
    return `${error.name}: ${error.message}`;
  }

  return error.message;
}

function readOpsWebhookConfig(
  env: Readonly<Record<string, string | undefined>>,
): OpsWebhookConfig | undefined {
  const url = env.JUNKYARD_OPS_WEBHOOK_URL?.trim();
  const secret = env.JUNKYARD_OPS_WEBHOOK_SECRET?.trim();

  if (!url || !secret) return undefined;

  return { url, secret };
}

async function sendDrainOpsWebhook(params: {
  readonly webhook: OpsWebhookConfig | undefined;
  readonly warning: DrainWarningPayload;
  readonly fetchFn: DrainFetch;
  readonly warn: (message: string) => void;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs: number;
}): Promise<void> {
  const url = params.webhook?.url.trim();
  const secret = params.webhook?.secret.trim();

  if (!url || !secret) {
    params.warn(
      `Ops webhook unconfigured; skipping ${OPS_WEBHOOK_EVENT} (${params.warning.command}:${params.warning.phase}).`,
    );

    return;
  }

  const sha = params.env?.GITHUB_SHA?.trim();
  const runId = params.env?.GITHUB_RUN_ID?.trim();
  const serverUrl = params.env?.GITHUB_SERVER_URL?.trim();
  const repo = params.env?.GITHUB_REPOSITORY?.trim();

  const runUrl =
    serverUrl && repo && runId ? `${serverUrl}/${repo}/actions/runs/${runId}` : undefined;

  const key = `${params.warning.command}:${params.warning.phase}:${runId || sha?.slice(0, 9) || "local"}`;

  const payload = JSON.stringify({
    id: crypto.randomUUID(),
    event: OPS_WEBHOOK_EVENT,
    key,
    timestamp: new Date().toISOString(),
    data: {
      command: params.warning.command,
      phase: params.warning.phase,
      error: params.warning.error,
      ...(params.warning.status !== undefined ? { status: params.warning.status } : undefined),
      ...(sha ? { sha } : undefined),
      ...(runUrl ? { runUrl } : undefined),
    },
  });

  const signature = signOpsWebhookBody(payload, secret);

  try {
    const response = await params.fetchFn(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(params.timeoutMs),
      headers: {
        "content-type": "application/json",
        [OPS_WEBHOOK_SIGNATURE_HEADER]: signature,
      },
      body: payload,
    });

    if (!response.ok) {
      params.warn(
        `Ops webhook returned HTTP ${response.status} for ${OPS_WEBHOOK_EVENT} (${key}).`,
      );
    }
  } catch (cause) {
    const detail = cause instanceof Error ? formatError(cause) : String(cause);
    params.warn(`Ops webhook delivery error: ${detail}`);
  }
}

export function loadDrainEnv(): DrainEnv {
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
    "JUNKYARD_OPS_WEBHOOK_URL",
    "JUNKYARD_OPS_WEBHOOK_SECRET",
    "GITHUB_SHA",
    "GITHUB_RUN_ID",
    "GITHUB_SERVER_URL",
    "GITHUB_REPOSITORY",
    "GITHUB_STEP_SUMMARY",
  ]) {
    const override = process.env[key]?.trim();

    if (override) out[key] = override;
  }

  return Schema.decodeUnknownSync(DeployEnv)(out);
}

export async function resolveDailyIngestionUrl(
  env: Readonly<Record<string, string | undefined>>,
  fetchFn: DrainFetch = fetch,
  fetchTimeoutMs = DEFAULT_DRAIN_FETCH_TIMEOUT_MS,
): Promise<string> {
  const explicit = env.DAILY_INGESTION_URL?.trim();

  if (explicit) return explicit.replace(/\/+$/u, "");

  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = env.CLOUDFLARE_API_TOKEN?.trim();

  if (!accountId || !apiToken) {
    throw new Error(
      "DAILY_INGESTION_URL or (CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN) is required to resolve DailyIngestion URL.",
    );
  }

  const res = await fetchFn(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/subdomain`,
    {
      headers: {
        authorization: `Bearer ${apiToken}`,
      },
      signal: AbortSignal.timeout(fetchTimeoutMs),
    },
  );

  if (!res.ok) {
    throw new Error(`Failed to resolve Cloudflare workers.dev subdomain: HTTP ${res.status}`);
  }

  const parsed: unknown = await res.json();
  const decoded = Schema.decodeUnknownSync(SubdomainResponse)(parsed);

  return `https://${DAILY_INGESTION_WORKER_NAME}.${decoded.result.subdomain}.workers.dev`;
}

export async function drainAndWait(
  params: DrainClientDeps & {
    readonly ttlMs?: number;
    readonly waitTimeoutMs?: number;
    readonly pollIntervalMs?: number;
  },
): Promise<DrainWaitResult> {
  const fetchFn = params.fetchFn ?? fetch;
  const webhookFetchFn = params.webhookFetchFn ?? fetchFn;
  const fetchTimeoutMs = params.fetchTimeoutMs ?? DEFAULT_DRAIN_FETCH_TIMEOUT_MS;
  const now = params.now ?? Date.now;
  const sleep = params.sleep ?? defaultSleep;
  const log = params.log ?? ((msg: string) => process.stdout.write(`${msg}\n`));
  const warn = params.warn ?? params.log ?? ((msg: string) => console.warn(msg));
  const ttlMs = params.ttlMs ?? DEFAULT_DRAIN_TTL_MS;
  const waitTimeoutMs = params.waitTimeoutMs ?? DEFAULT_DRAIN_WAIT_TIMEOUT_MS;
  const pollIntervalMs = params.pollIntervalMs ?? DEFAULT_DRAIN_POLL_INTERVAL_MS;
  const baseUrl = params.baseUrl.replace(/\/+$/u, "");

  const headers = {
    authorization: `Bearer ${params.operatorKey}`,
    "content-type": "application/json",
  };

  const startedAt = now();
  let drainPayload: typeof DrainPostResponse.Type;

  try {
    const drainRes = await fetchFn(`${baseUrl}/drain`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ttlMs }),
      signal: AbortSignal.timeout(fetchTimeoutMs),
    });

    if (drainRes.status === 404) {
      log(
        "DailyIngestion POST /drain returned HTTP 404 (pre-drain deployment); proceeding without drain.",
      );

      return { outcome: "unsupported_pre_drain" };
    }

    if (!drainRes.ok) {
      const body = await drainRes.text().catch(() => "");
      const error = `DailyIngestion POST /drain failed: HTTP ${drainRes.status}${body ? ` ${body}` : ""}`;
      warn(`WARNING: ${error}; proceeding with deploy.`);

      await sendDrainOpsWebhook({
        webhook: params.opsWebhook,
        warning: {
          command: "drain",
          phase: "drain_request",
          error,
          status: drainRes.status,
        },
        fetchFn: webhookFetchFn,
        warn,
        env: params.env,
        timeoutMs: fetchTimeoutMs,
      });

      return {
        outcome: "warning",
        phase: "drain_request",
        error,
        status: drainRes.status,
      };
    }

    drainPayload = Schema.decodeUnknownSync(DrainPostResponse)(await drainRes.json());
  } catch (cause) {
    const detail = cause instanceof Error ? formatError(cause) : String(cause);
    const error = `DailyIngestion POST /drain failed: ${detail}`;
    warn(`WARNING: ${error}; proceeding with deploy.`);

    await sendDrainOpsWebhook({
      webhook: params.opsWebhook,
      warning: {
        command: "drain",
        phase: "drain_request",
        error,
      },
      fetchFn: webhookFetchFn,
      warn,
      env: params.env,
      timeoutMs: fetchTimeoutMs,
    });

    return {
      outcome: "warning",
      phase: "drain_request",
      error,
    };
  }

  let activeOperatorPass =
    drainPayload.activeOperatorPass !== undefined
      ? drainPayload.activeOperatorPass
      : (drainPayload.activePasses[0] ?? null);

  let activeSources: readonly string[] = drainPayload.activeSources;
  const drainUntil = drainPayload.drainUntil;

  log(
    `Ingestion drain enabled until ${drainUntil ? new Date(drainUntil).toISOString() : "unknown"} (activeOperatorPass=${activeOperatorPass ?? "none"}, activeSources=${activeSources.join(",") || "none"}).`,
  );

  if (activeOperatorPass === null && activeSources.length === 0) {
    return {
      outcome: "idle",
      drainUntil,
      polls: 0,
      elapsedMs: Math.max(0, now() - startedAt),
    };
  }

  const deadline = startedAt + waitTimeoutMs;
  let polls = 0;

  while (now() < deadline) {
    const remaining = deadline - now();

    if (remaining <= 0) break;

    await sleep(Math.min(pollIntervalMs, remaining));
    polls += 1;

    try {
      const statusRes = await fetchFn(`${baseUrl}/status`, {
        method: "GET",
        headers: { authorization: `Bearer ${params.operatorKey}` },
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });

      if (!statusRes.ok) {
        log(`Poll #${polls}: GET /status returned HTTP ${statusRes.status}; retrying.`);
        continue;
      }

      const statusPayload = Schema.decodeUnknownSync(StatusDrainResponse)(await statusRes.json());
      activeOperatorPass = statusPayload.drain.activeOperatorPass;
      activeSources = statusPayload.drain.activeSources;

      log(
        `Poll #${polls}: activeOperatorPass=${activeOperatorPass ?? "none"}, activeSources=${activeSources.join(",") || "none"} (elapsed=${Math.max(0, now() - startedAt)}ms).`,
      );

      if (activeOperatorPass === null && activeSources.length === 0) {
        return {
          outcome: "idle",
          drainUntil: statusPayload.drain.drainUntil,
          polls,
          elapsedMs: Math.max(0, now() - startedAt),
        };
      }
    } catch (cause) {
      const detail = cause instanceof Error ? formatError(cause) : String(cause);
      log(`Poll #${polls}: GET /status error (${detail}); retrying.`);
    }
  }

  const elapsedMs = Math.max(0, now() - startedAt);
  log(
    `Ingestion drain wait reached ${Math.round(waitTimeoutMs / 1000)}s bound with active work still reported (activeOperatorPass=${activeOperatorPass ?? "none"}, activeSources=${activeSources.join(",") || "none"}); proceeding with deploy.`,
  );

  return {
    outcome: "timed_out",
    drainUntil,
    activeOperatorPass,
    activeSources,
    polls,
    elapsedMs,
  };
}

export async function clearDrain(params: DrainClientDeps): Promise<DrainClearOutcome> {
  const fetchFn = params.fetchFn ?? fetch;
  const webhookFetchFn = params.webhookFetchFn ?? fetchFn;
  const fetchTimeoutMs = params.fetchTimeoutMs ?? DEFAULT_DRAIN_FETCH_TIMEOUT_MS;
  const log = params.log ?? ((msg: string) => process.stdout.write(`${msg}\n`));
  const warn = params.warn ?? params.log ?? ((msg: string) => console.warn(msg));
  const baseUrl = params.baseUrl.replace(/\/+$/u, "");

  try {
    const res = await fetchFn(`${baseUrl}/drain`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${params.operatorKey}` },
      signal: AbortSignal.timeout(fetchTimeoutMs),
    });

    if (res.status === 404) {
      log(
        "DailyIngestion DELETE /drain returned HTTP 404 (pre-drain deployment); nothing to clear.",
      );

      return { outcome: "unsupported_pre_drain" };
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const error = `DailyIngestion DELETE /drain failed: HTTP ${res.status}${body ? ` ${body}` : ""}`;
      warn(`WARNING: ${error}; proceeding with deploy.`);

      await sendDrainOpsWebhook({
        webhook: params.opsWebhook,
        warning: {
          command: "clear",
          phase: "clear_request",
          error,
          status: res.status,
        },
        fetchFn: webhookFetchFn,
        warn,
        env: params.env,
        timeoutMs: fetchTimeoutMs,
      });

      return {
        outcome: "warning",
        phase: "clear_request",
        error,
        status: res.status,
      };
    }

    const decoded = Schema.decodeUnknownSync(DrainClearResponse)(await res.json());
    const resumedPasses = decoded.resumedPasses ?? [];

    log(`Ingestion drain cleared (resumedPasses=${resumedPasses.join(",") || "none"}).`);

    return {
      outcome: "cleared",
      resumedPasses,
    };
  } catch (cause) {
    const detail = cause instanceof Error ? formatError(cause) : String(cause);
    const error = `DailyIngestion DELETE /drain failed: ${detail}`;
    warn(`WARNING: ${error}; proceeding with deploy.`);

    await sendDrainOpsWebhook({
      webhook: params.opsWebhook,
      warning: {
        command: "clear",
        phase: "clear_request",
        error,
      },
      fetchFn: webhookFetchFn,
      warn,
      env: params.env,
      timeoutMs: fetchTimeoutMs,
    });

    return {
      outcome: "warning",
      phase: "clear_request",
      error,
    };
  }
}

export async function runDrainCommand(
  command: "drain" | "clear",
  options?: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetchFn?: DrainFetch;
    readonly webhookFetchFn?: DrainFetch;
    readonly fetchTimeoutMs?: number;
    readonly ttlMs?: number;
    readonly waitTimeoutMs?: number;
    readonly pollIntervalMs?: number;
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly log?: (message: string) => void;
    readonly warn?: (message: string) => void;
  },
): Promise<DrainWaitResult | DrainClearOutcome> {
  const fetchFn = options?.fetchFn ?? fetch;
  const webhookFetchFn = options?.webhookFetchFn ?? fetchFn;
  const fetchTimeoutMs = options?.fetchTimeoutMs ?? DEFAULT_DRAIN_FETCH_TIMEOUT_MS;
  const log = options?.log ?? ((msg: string) => process.stdout.write(`${msg}\n`));
  const warn = options?.warn ?? options?.log ?? ((msg: string) => console.warn(msg));

  let env: Readonly<Record<string, string | undefined>>;

  if (options?.env) {
    env = options.env;
  } else {
    try {
      env = loadDrainEnv();
    } catch (cause) {
      const detail = cause instanceof Error ? formatError(cause) : String(cause);
      const error = `Failed to load deploy env: ${detail}`;
      warn(`WARNING: ${error}; proceeding with deploy.`);

      await sendDrainOpsWebhook({
        webhook: readOpsWebhookConfig(process.env),
        warning: {
          command,
          phase: "config",
          error,
        },
        fetchFn: webhookFetchFn,
        warn,
        env: process.env,
        timeoutMs: fetchTimeoutMs,
      });

      return {
        outcome: "warning",
        phase: "config",
        error,
      };
    }
  }

  const opsWebhook = readOpsWebhookConfig(env);
  const operatorKey = env.INGESTION_OPERATOR_KEY?.trim();

  if (!operatorKey) {
    const error = "INGESTION_OPERATOR_KEY is required (in JUNKYARD_DEPLOY_ENV_JSON or env).";
    warn(`WARNING: ${error}; proceeding with deploy.`);

    await sendDrainOpsWebhook({
      webhook: opsWebhook,
      warning: {
        command,
        phase: "config",
        error,
      },
      fetchFn: webhookFetchFn,
      warn,
      env,
      timeoutMs: fetchTimeoutMs,
    });

    return {
      outcome: "warning",
      phase: "config",
      error,
    };
  }

  let baseUrl: string;

  try {
    baseUrl = await resolveDailyIngestionUrl(env, fetchFn, fetchTimeoutMs);
  } catch (cause) {
    const detail = cause instanceof Error ? formatError(cause) : String(cause);
    const error = `Failed to resolve DailyIngestion URL: ${detail}`;
    warn(`WARNING: ${error}; proceeding with deploy.`);

    await sendDrainOpsWebhook({
      webhook: opsWebhook,
      warning: {
        command,
        phase: "resolve_url",
        error,
      },
      fetchFn: webhookFetchFn,
      warn,
      env,
      timeoutMs: fetchTimeoutMs,
    });

    return {
      outcome: "warning",
      phase: "resolve_url",
      error,
    };
  }

  const sharedDeps: DrainClientDeps = {
    baseUrl,
    operatorKey,
    fetchFn,
    webhookFetchFn,
    env,
    fetchTimeoutMs,
    log,
    warn,
    ...(opsWebhook !== undefined ? { opsWebhook } : undefined),
    ...(options?.now !== undefined ? { now: options.now } : undefined),
    ...(options?.sleep !== undefined ? { sleep: options.sleep } : undefined),
  };

  if (command === "drain") {
    return await drainAndWait({
      ...sharedDeps,
      ...(options?.ttlMs !== undefined ? { ttlMs: options.ttlMs } : undefined),
      ...(options?.waitTimeoutMs !== undefined
        ? { waitTimeoutMs: options.waitTimeoutMs }
        : undefined),
      ...(options?.pollIntervalMs !== undefined
        ? { pollIntervalMs: options.pollIntervalMs }
        : undefined),
    });
  }

  return await clearDrain(sharedDeps);
}

if (import.meta.main) {
  const command = process.argv[2];

  if (command !== "drain" && command !== "clear") {
    throw new Error("Usage: bun scripts/ingestion-drain.ts <drain|clear>");
  }

  await runDrainCommand(command);
}
