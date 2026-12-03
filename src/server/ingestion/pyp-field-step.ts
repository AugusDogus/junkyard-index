import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { put } from "@vercel/blob";
import type { BristolStep } from "./bristol-delivery-receipt";

function currentProductionDay(day: string | undefined) {
  return process.env.VERCEL_ENV === "production" &&
    day === new Date().toISOString().slice(0, 10)
    ? day
    : null;
}

export const pypFieldDay = () =>
  currentProductionDay(process.env.PYP_FIELD_DAY);

export function pypReceiptSelection() {
  const field = pypFieldDay();
  if (field) return { day: field, passive: false };
  const census =
    process.env.VERCEL === "1"
      ? currentProductionDay(process.env.PYP_CENSUS_DAY)
      : null;
  return census ? { day: census, passive: true } : null;
}

export type PypCurlCall = {
  attemptId: string;
  host: string;
  yard: string | null;
  page: number | null;
  startedAt: number;
  finishedAt: number;
  requestBytes: number | null;
  status: number | null;
  challenge: boolean;
  retryAfter?: string | null;
  physical: "sent" | "unsent" | "unknown";
  failed: boolean;
};

type Census = { calls: PypCurlCall[]; overflow: number };
const scope = new AsyncLocalStorage<{ census: Census; passive: boolean }>();
export const observingPypCalls = () => scope.getStore() !== undefined;
export const observingPassivePypCalls = () =>
  scope.getStore()?.passive === true;

export async function pypNativeCaptureDay(
  loadRun: () => Promise<{
    source: string | null;
    scheduleKey: string | null;
    startedAt: Date;
  }>,
) {
  const selection = pypReceiptSelection();
  if (!selection) return null;
  if (!selection.passive) return selection.day;
  if (!observingPassivePypCalls()) return null;
  try {
    const run = await loadRun();
    return run.source === "pyp" &&
      run.scheduleKey === selection.day &&
      run.startedAt.toISOString().slice(0, 10) === selection.day
      ? selection.day
      : null;
  } catch {
    console.warn(
      "PYP native capture could not verify the ordinary run. The crawl continues without a native receipt.",
    );
    return null;
  }
}

export function recordPypCall(call: PypCurlCall) {
  const census = scope.getStore()?.census;
  if (!census) return;
  if (census.calls.length >= 256) census.overflow++;
  else census.calls.push(call);
}

export async function observePypStep<A>(
  work: () => Promise<A>,
  save: (value: Census) => Promise<void>,
  passive = false,
) {
  const census: Census = { calls: [], overflow: 0 };
  try {
    return await scope.run({ census, passive }, work);
  } finally {
    try {
      await save(census);
    } catch {
      console.error(
        "PYP step receipt upload failed. Exclude this attempt from field qualification.",
      );
    }
  }
}

export async function savePypStep(
  day: string,
  step: BristolStep,
  census: Census,
) {
  const invocation = randomUUID();
  const key = createHash("sha256")
    .update(JSON.stringify([step.runId, step.stepId, step.attempt]))
    .digest("hex");
  const path =
    "rewrite/pyp/physical/v1/" + day + "/" + key + "/" + invocation + ".json";
  const value = {
    version: 1,
    source: "pyp",
    day,
    ...step,
    invocation,
    ...census,
  };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      put(path, JSON.stringify(value), {
        access: "private",
        allowOverwrite: false,
        addRandomSuffix: false,
        contentType: "application/json",
        abortSignal: controller.signal,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            new Error(
              "PYP attempt receipt exceeded its five-second storage deadline.",
            ),
          );
        }, 5000);
      }),
    ]);
    if (result.pathname !== path) throw Error("PYP step receipt changed path.");
  } finally {
    clearTimeout(timer);
  }
}
