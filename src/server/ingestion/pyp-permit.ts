import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout } from "node:timers/promises";
import { z } from "zod/v4";
import {
  configuredCrawlBudget,
  finishYardGet,
  postCrawlBudget,
  type AttemptOutcome,
} from "./crawl-permit";
import { ProviderCapacityDeferred } from "./provider-chunk-clock";

const reply = z.discriminatedUnion("decision", [
  z.strictObject({
    decision: z.literal("send"),
    validForMs: z.int().min(1).max(1000),
  }),
  z.strictObject({
    decision: z.literal("defer"),
    waitMs: z.int().positive().optional(),
  }),
]);

type PypPermit = {
  admit: (attempt: {
    id: string;
    url: string;
    yard: string | null;
    signal: AbortSignal;
  }) => Promise<number>;
  finish: (id: string, outcome: AttemptOutcome) => Promise<void>;
};

const scope = new AsyncLocalStorage<PypPermit>();
export const withPypPermit = <A>(permit: PypPermit, work: () => Promise<A>) =>
  scope.run(permit, work);

function requirePermit() {
  if (process.env.VERCEL_ENV !== "production") return false;
  const flag = process.env.PYP_SHARED_BUDGET;
  if (flag !== undefined && flag !== "true" && flag !== "false")
    throw new Error("PYP_SHARED_BUDGET must be true or false before dispatch.");
  const fieldDay = process.env.PYP_FIELD_DAY;
  if (fieldDay !== undefined && !z.iso.date().safeParse(fieldDay).success)
    throw new Error("PYP_FIELD_DAY must be a UTC date before dispatch.");
  return (
    flag === "true" ||
    (fieldDay !== undefined &&
      fieldDay <= new Date().toISOString().slice(0, 10))
  );
}

export function activePypPermit() {
  const permit = scope.getStore();
  if (!permit && requirePermit())
    throw new Error(
      "PYP has no ordinary workflow writer identity. Restore its reserved deployment and workflow before dispatch.",
    );
  return permit;
}

export function configuredPypPermit(runId: string, workflowId: () => string) {
  if (!requirePermit()) return null;
  const budget = configuredCrawlBudget();
  const deploymentId = process.env.VERCEL_DEPLOYMENT_ID;
  if (!budget || !deploymentId)
    throw new Error(
      "PYP shared admission requires the CrawlBudget origin, Vercel key and serving deployment ID. No yard request was sent.",
    );
  const sender = {
    runId,
    workflowRunId: workflowId(),
    deploymentId,
    day: new Date().toISOString().slice(0, 10),
  };
  return {
    async admit({ id, url, yard, signal }) {
      // Pacing can wait in the current chunk. Longer provider holds use the
      // ordinary workflow's durable capacity deferral and recheck the ledger.
      const deadline = performance.now() + 10_000;
      for (;;) {
        const started = performance.now();
        let decision: z.infer<typeof reply>;
        try {
          const response = await postCrawlBudget(
            budget,
            "pyp/admit",
            JSON.stringify({ ...sender, id, url, yard }),
            AbortSignal.any([signal, AbortSignal.timeout(3000)]),
          );
          if (response.status !== 200) {
            await response.body?.cancel();
            throw new Error("Admission returned HTTP " + response.status);
          }
          decision = reply.parse(await response.json());
        } catch (cause) {
          throw new Error(
            "PYP grant " +
              id +
              " could not be confirmed. No yard request was sent. Reconcile the pending attempt in CrawlBudget.",
            { cause },
          );
        }
        if (decision.decision === "send") return started + decision.validForMs;
        if (
          decision.waitMs === undefined ||
          performance.now() + decision.waitMs >= deadline
        )
          throw new ProviderCapacityDeferred({
            provider: "PYP",
            detail:
              "the shared writer window, capacity or cooldown bars this send",
          });
        await setTimeout(decision.waitMs, undefined, { signal });
      }
    },
    finish: (id, outcome) => finishYardGet(budget, id, outcome),
  } satisfies PypPermit;
}
