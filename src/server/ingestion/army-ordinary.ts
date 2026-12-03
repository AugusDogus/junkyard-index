import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { BristolStep } from "./bristol-delivery-receipt";
import { configuredCrawlBudget } from "./crawl-permit";
import {
  armyDailyAttemptId,
  readArmyOrdinaryDocument,
} from "./army-ordinary-document";
import { armyEnrollments } from "./army-ordinary-selection";
import type { OrdinaryCheckpoint } from "./ordinary-provider-receipts";
import { retainPrivateCrawlBlob } from "./private-crawl-blob";

const catalog = new AsyncLocalStorage<() => Promise<string>>();

export function selectedArmyCatalog() {
  const read = catalog.getStore();
  if (
    !read &&
    armyEnrollments().some(
      ({ day }) => day === new Date().toISOString().slice(0, 10),
    )
  )
    throw Error(
      "The scheduled Army run owns the catalog. Wait for its verified Worker response.",
    );
  return read;
}

type LedgerRun = {
  id: string;
  source: string;
  scheduleKey: string | null;
  workflowRunId: string | null;
  activeSlot: number | null;
  status: string;
};

export function armyOrdinaryCapture(
  day: string,
  run: LedgerRun,
  step: BristolStep | undefined,
  token: string,
  trigger: "ordinary" | "cron" = "ordinary",
) {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day && run.scheduleKey !== day) return null;
  const budget = configuredCrawlBudget();
  if (
    !budget ||
    !token ||
    run.scheduleKey !== day ||
    run.source !== "army" ||
    run.status !== "running" ||
    run.activeSlot !== 1 ||
    !run.workflowRunId ||
    !z.string().uuid().safeParse(run.id).success ||
    step?.runId !== run.id ||
    !step.stepId ||
    !Number.isSafeInteger(step.attempt) ||
    step.attempt < 1
  )
    throw Error(
      "Army requires the active scheduled source, its original Workflow step and the shared budget. Hold the catalog request.",
    );
  const demand = {
    day,
    runId: trigger === "cron" ? armyDailyAttemptId(day) : run.id,
  };
  let receipt:
    | Awaited<ReturnType<typeof readArmyOrdinaryDocument>>["receipt"]
    | undefined;
  const read = async () => {
    // A retried step or a later UTC day may only recover the original bytes.
    const recover = () =>
      readArmyOrdinaryDocument(
        budget,
        demand,
        trigger === "cron" ? "scheduled" : "recover",
      );
    const first =
      trigger === "ordinary" &&
      step.attempt === 1 &&
      new Date().toISOString().slice(0, 10) === day;
    const result = first
      ? await readArmyOrdinaryDocument(budget, demand, "ordinary").catch(
          async (dispatchError: unknown) => {
            try {
              return await recover();
            } catch (recoveryError) {
              throw new AggregateError(
                [dispatchError, recoveryError],
                "Army has no verified original catalog. Inspect the Worker attempt before resuming the checkpoint.",
              );
            }
          },
        )
      : await recover();
    receipt = result.receipt;
    return result.html;
  };
  return {
    run: <T>(fetchChunk: () => Promise<T>) => catalog.run(read, fetchChunk),
    checkpoint: async (checkpoint: OrdinaryCheckpoint) => {
      if (
        !receipt ||
        checkpoint.pagesBefore !== 0 ||
        checkpoint.pagesAfter !== 1
      )
        throw Error(
          "Army has no winning one-page Worker receipt. Hold this comparison day.",
        );
      const body = Buffer.from(
        JSON.stringify({
          day,
          runId: run.id,
          ...(trigger === "cron" ? { nativeRunId: demand.runId } : {}),
          step,
          workflowRunId: run.workflowRunId,
          receipt,
          checkpoint,
        }),
      );
      const hash = createHash("sha256").update(body).digest("hex");
      await retainPrivateCrawlBlob(
        `ordinary-provider/army-worker/v1/${day}/${run.id}/${hash}-${randomUUID()}.json`,
        body,
        token,
        "application/json",
        "Army",
      );
    },
  };
}
