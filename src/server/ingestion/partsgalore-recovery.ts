import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { BristolStep } from "./bristol-delivery-receipt";
import { configuredCrawlBudget } from "./crawl-permit";
import { readPartsGaloreDocument } from "./partsgalore-document";
import { partsGaloreScheduledDays } from "./partsgalore-selection";
import type { OrdinaryCheckpoint } from "./ordinary-provider-receipts";
import { retainPrivateCrawlBlob } from "./private-crawl-blob";

const catalog = new AsyncLocalStorage<() => Promise<string>>();

export function selectedPartsGaloreCatalog() {
  const read = catalog.getStore();
  if (
    !read &&
    partsGaloreScheduledDays().some(
      (day) => day === new Date().toISOString().slice(0, 10),
    )
  )
    throw Error(
      "The scheduled Parts Galore run owns the catalog. Wait for its verified Worker response.",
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

export function partsGaloreRecovery(
  day: string,
  run: LedgerRun,
  step: BristolStep | undefined,
  token: string,
) {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day && run.scheduleKey !== day) return null;
  const budget = configuredCrawlBudget();
  if (
    !budget ||
    !token ||
    run.scheduleKey !== day ||
    run.source !== "partsgalore" ||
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
      "Parts Galore requires the active scheduled source, its original Workflow step and the shared budget. Hold the catalog request.",
    );
  let receipt:
    | Awaited<ReturnType<typeof readPartsGaloreDocument>>["receipt"]
    | undefined;
  const read = async () => {
    const result = await readPartsGaloreDocument(budget, {
      day,
      runId: run.id,
    });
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
          "Parts Galore has no winning one-page Worker receipt. Hold this comparison day.",
        );
      const body = Buffer.from(
        JSON.stringify({
          day,
          runId: run.id,
          step,
          workflowRunId: run.workflowRunId,
          receipt,
          checkpoint,
        }),
      );
      const hash = createHash("sha256").update(body).digest("hex");
      await retainPrivateCrawlBlob(
        `ordinary-provider/partsgalore-worker/v1/${day}/${run.id}/${hash}-${randomUUID()}.json`,
        body,
        token,
        "application/json",
        "Parts Galore",
      );
    },
  };
}
