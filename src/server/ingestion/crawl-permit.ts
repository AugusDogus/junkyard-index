import { createHash } from "node:crypto";
import { z } from "zod";
import type { BristolRun } from "./bristol-run";
import { crawlTraffic } from "./crawl-traffic";

const BudgetOrigin = z
  .string()
  .regex(
    /^https:\/\/junkyard-index-rewrite-crawlbu[a-z0-9-]+\.augusdogus\.workers\.dev$/,
  );
const Key = z.string().regex(/^[0-9a-f]{64}$/);
const Decision = z.discriminatedUnion("decision", [
  z
    .object({
      decision: z.literal("send"),
      validForMs: z.number().int().min(1).max(1000),
    })
    .strict(),
  z.object({ decision: z.literal("defer") }).strict(),
]);

export type CrawlBudget = { origin: string; key: string };
export type YardAttempt = { source: string; yard: string; url: string };
export type CrawlDestination =
  | {
      readonly kind: "inventory";
      readonly localYard: string;
      readonly url: string;
    }
  | {
      readonly kind: "discovery";
      readonly method: "GET";
      readonly url: string;
    };
type GroupDestination = {
  readonly kind: "group";
  readonly method: "GET" | "POST";
  readonly localYards: readonly string[];
  readonly url: string;
};
export type CrawlDocumentAttempt = {
  readonly source: string;
  readonly wire:
    | { readonly method: "GET" }
    | { readonly method: "POST"; readonly body: string };
} & (
  | { readonly destination: CrawlDestination; readonly native?: never }
  | {
      readonly destination: GroupDestination;
      readonly native: {
        readonly runId: string;
        readonly logicalKeySha256: string;
      };
    }
);
export type AttemptOutcome =
  | { kind: "unanswered" }
  | {
      kind: "response";
      status: number;
      challenge: boolean;
      retryAfter: string | null;
    };

export function configuredCrawlBudget(): CrawlBudget | null {
  const origin = process.env.CRAWL_BUDGET_ORIGIN;
  const key = process.env.CRAWL_BUDGET_VERCEL_KEY;
  if (origin === undefined && key === undefined) return null;
  const config = z
    .object({ origin: BudgetOrigin, key: Key })
    .safeParse({ origin, key });
  if (!config.success)
    throw new Error(
      "Crawler admission configuration is incomplete or invalid. Restore the parallel CrawlBudget origin and Vercel key before retrying.",
    );
  return config.data;
}

function post(
  budget: CrawlBudget,
  command:
    | "admit"
    | "finish"
    | "bristol/fallback-admit"
    | "tulsa/fallback-admit",
  body: string,
  signal: AbortSignal,
) {
  return crawlTraffic.exit(() =>
    fetch(budget.origin + "/v1/vercel/" + command, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal,
      headers: {
        authorization: "Bearer " + budget.key,
        "content-type": "application/json",
      },
      body,
    }),
  );
}

export class CrawlAdmissionError extends Error {
  constructor(
    readonly reason: "deferred" | "unknown",
    readonly attemptId: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CrawlAdmissionError";
  }
}

export async function admitCrawlDocument(
  budget: CrawlBudget,
  attempt: CrawlDocumentAttempt,
  signal: AbortSignal,
  fallback?: BristolRun,
) {
  const id = crypto.randomUUID();
  const started = performance.now();
  const request = {
    id,
    source: attempt.source,
    destination: attempt.destination,
    ...(attempt.native && {
      native: {
        runId: attempt.native.runId,
        logicalKeySha256: attempt.native.logicalKeySha256,
        requestBodySha256: createHash("sha256")
          .update(attempt.wire.method === "POST" ? attempt.wire.body : "")
          .digest("hex"),
      },
    }),
  };
  const target =
    attempt.destination.kind === "inventory"
      ? attempt.destination.localYard
      : new URL(attempt.destination.url).host;
  const body = JSON.stringify(
    fallback ? { ...fallback, attempt: request } : request,
  );
  let decision: z.infer<typeof Decision>;
  try {
    const response = await post(
      budget,
      fallback
        ? attempt.source === "chasencars"
          ? "tulsa/fallback-admit"
          : "bristol/fallback-admit"
        : "admit",
      body,
      AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    );
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error("Admission returned HTTP " + response.status);
    }
    decision = Decision.parse(await response.json());
  } catch (cause) {
    throw new CrawlAdmissionError(
      "unknown",
      id,
      "Unknown admission for " +
        attempt.source +
        "/" +
        target +
        " attempt " +
        id +
        ". No yard request sent. Reconcile the attempt before retrying.",
      { cause },
    );
  }
  if (decision.decision === "defer")
    throw new CrawlAdmissionError(
      "deferred",
      id,
      "Shared crawl budget deferred " +
        attempt.source +
        "/" +
        target +
        ". Keep the checkpoint and retry after capacity or cooldown is available.",
    );
  return { id, expires: started + decision.validForMs };
}

export async function finishYardGet(
  budget: CrawlBudget,
  id: string,
  outcome: AttemptOutcome,
) {
  const body = JSON.stringify({ id, outcome });
  const finish = async () => {
    const response = await post(
      budget,
      "finish",
      body,
      AbortSignal.timeout(3000),
    );
    if (response.status === 204) return;
    await response.body?.cancel();
    throw new Error("Completion returned HTTP " + response.status);
  };
  try {
    await finish();
  } catch {
    try {
      await finish();
    } catch (cause) {
      throw new Error(
        "Could not confirm crawl attempt " +
          id +
          ". Reconcile its terminal observation before another dispatch.",
        { cause },
      );
    }
  }
}
