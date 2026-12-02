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
export const pypReceiptDay = () =>
  pypFieldDay() ?? currentProductionDay(process.env.PYP_CENSUS_DAY);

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
  retryAfter: string | null;
  physical: "sent" | "unsent" | "unknown";
  failed: boolean;
};

type Census = { calls: PypCurlCall[]; overflow: number };
const scope = new AsyncLocalStorage<Census>();
export const observingPypCalls = () => scope.getStore() !== undefined;

export function recordPypCall(call: PypCurlCall) {
  const census = scope.getStore();
  if (!census) return;
  if (census.calls.length >= 256) census.overflow++;
  else census.calls.push(call);
}

export async function observePypStep<A>(
  work: () => Promise<A>,
  save: (value: Census) => Promise<void>,
) {
  const census: Census = { calls: [], overflow: 0 };
  try {
    return await scope.run(census, work);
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
  const result = await put(path, JSON.stringify(value), {
    access: "private",
    allowOverwrite: false,
    addRandomSuffix: false,
    contentType: "application/json",
    abortSignal: AbortSignal.timeout(5000),
  });
  if (result.pathname !== path) throw Error("PYP step receipt changed path.");
}
