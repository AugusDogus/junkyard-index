import { createHash, randomUUID } from "node:crypto";
import { put } from "@vercel/blob";
import type { PullapartWireCensus } from "./pullapart-wire-census";

type SourceStep = {
  runId: string;
  stepId: string;
  attempt: number;
  locationId: number;
  makeId: number;
};

export async function savePullapartCensus(
  step: SourceStep,
  census: PullapartWireCensus,
) {
  const invocation = randomUUID();
  const key = createHash("sha256")
    .update(JSON.stringify([step.runId, step.stepId, step.attempt]))
    .digest("hex");
  const path =
    "rewrite/pullapart/physical/v1/" + key + "/" + invocation + ".json";
  const body = JSON.stringify({
    source: "pullapart",
    version: 1,
    invocation,
    ...step,
    ...census,
  });
  const saved = await put(path, body, {
    access: "private",
    allowOverwrite: false,
    addRandomSuffix: false,
    contentType: "application/json",
    abortSignal: AbortSignal.timeout(5000),
  });
  if (saved.pathname !== path)
    throw Error("Pull-A-Part receipt path differs from its native step.");
}
