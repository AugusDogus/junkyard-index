import { Schema } from "effect";

export const DEFAULT_DRAIN_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_DRAIN_WAIT_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_DRAIN_POLL_INTERVAL_MS = 5 * 1000;
const DAILY_INGESTION_WORKER_NAME = "junkyard-index-daily-ingestion";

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
    };

export type DrainClearOutcome =
  | {
      readonly outcome: "cleared";
      readonly resumedPasses: readonly string[];
    }
  | {
      readonly outcome: "unsupported_pre_drain";
    };

export type DrainFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface DrainClientDeps {
  readonly baseUrl: string;
  readonly operatorKey: string;
  readonly fetchFn?: DrainFetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (message: string) => void;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function loadDrainEnv(): DrainEnv {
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
  ]) {
    const override = process.env[key]?.trim();

    if (override) out[key] = override;
  }

  return Schema.decodeUnknownSync(DeployEnv)(out);
}

export async function resolveDailyIngestionUrl(
  env: Readonly<Record<string, string | undefined>>,
  fetchFn: DrainFetch = fetch,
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
  const now = params.now ?? Date.now;
  const sleep = params.sleep ?? defaultSleep;
  const log = params.log ?? ((msg: string) => process.stdout.write(`${msg}\n`));
  const ttlMs = params.ttlMs ?? DEFAULT_DRAIN_TTL_MS;
  const waitTimeoutMs = params.waitTimeoutMs ?? DEFAULT_DRAIN_WAIT_TIMEOUT_MS;
  const pollIntervalMs = params.pollIntervalMs ?? DEFAULT_DRAIN_POLL_INTERVAL_MS;
  const baseUrl = params.baseUrl.replace(/\/+$/u, "");

  const headers = {
    authorization: `Bearer ${params.operatorKey}`,
    "content-type": "application/json",
  };

  const startedAt = now();

  const drainRes = await fetchFn(`${baseUrl}/drain`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ttlMs }),
  });

  if (drainRes.status === 404) {
    log(
      "DailyIngestion POST /drain returned HTTP 404 (pre-drain deployment); proceeding without drain.",
    );

    return { outcome: "unsupported_pre_drain" };
  }

  if (!drainRes.ok) {
    const body = await drainRes.text();

    throw new Error(`DailyIngestion POST /drain failed: HTTP ${drainRes.status} ${body}`);
  }

  const drainPayload = Schema.decodeUnknownSync(DrainPostResponse)(await drainRes.json());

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
    } catch (error) {
      log(
        `Poll #${polls}: GET /status error (${error instanceof Error ? error.message : String(error)}); retrying.`,
      );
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
  const log = params.log ?? ((msg: string) => process.stdout.write(`${msg}\n`));
  const baseUrl = params.baseUrl.replace(/\/+$/u, "");

  const res = await fetchFn(`${baseUrl}/drain`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${params.operatorKey}` },
  });

  if (res.status === 404) {
    log("DailyIngestion DELETE /drain returned HTTP 404 (pre-drain deployment); nothing to clear.");

    return { outcome: "unsupported_pre_drain" };
  }

  if (!res.ok) {
    const body = await res.text();

    throw new Error(`DailyIngestion DELETE /drain failed: HTTP ${res.status} ${body}`);
  }

  const decoded = Schema.decodeUnknownSync(DrainClearResponse)(await res.json());
  const resumedPasses = decoded.resumedPasses ?? [];

  log(`Ingestion drain cleared (resumedPasses=${resumedPasses.join(",") || "none"}).`);

  return {
    outcome: "cleared",
    resumedPasses,
  };
}

if (import.meta.main) {
  const command = process.argv[2];

  if (command !== "drain" && command !== "clear") {
    throw new Error("Usage: bun scripts/ingestion-drain.ts <drain|clear>");
  }

  const env = loadDrainEnv();
  const operatorKey = env.INGESTION_OPERATOR_KEY?.trim();

  if (!operatorKey) {
    throw new Error("INGESTION_OPERATOR_KEY is required (in JUNKYARD_DEPLOY_ENV_JSON or env).");
  }

  const baseUrl = await resolveDailyIngestionUrl(env);

  if (command === "drain") {
    await drainAndWait({ baseUrl, operatorKey });
  } else {
    await clearDrain({ baseUrl, operatorKey });
  }
}
