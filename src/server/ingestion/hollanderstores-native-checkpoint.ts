import { createHash } from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { get, put } from "@vercel/blob";
import type { BristolStep } from "./bristol-delivery-receipt";
import type { FetchedDurableSourceChunk } from "./durable-ingestion-types";
import type { HollanderstoresDurableCursor } from "./hollanderstores-durable-cursor";
import type { HollanderCardObservation } from "./hollanderstores-observation";
import { configuredCrawlBudget } from "./crawl-permit";

const compress = promisify(gzip);
const hash = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

async function retain(
  runId: string,
  bytes: Uint8Array,
  suffix: string,
  token: string,
) {
  const sha256 = hash(bytes);
  const path = "rewrite/hollander-native/v1/" + runId + "/" + sha256 + suffix;
  const options = {
    access: "private" as const,
    token,
  };
  try {
    const stored = await put(
      path,
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      {
        ...options,
        abortSignal: AbortSignal.timeout(15000),
        addRandomSuffix: false,
        allowOverwrite: false,
        contentType: "application/octet-stream",
      },
    );
    if (stored.pathname !== path)
      throw new Error("Unexpected Hollander archive path.");
  } catch (cause) {
    const stored = await get(path, {
      ...options,
      abortSignal: AbortSignal.timeout(15000),
      useCache: false,
      headers: { "accept-encoding": "identity" },
    });
    if (
      !stored ||
      stored.statusCode !== 200 ||
      stored.blob.pathname !== path ||
      stored.blob.size !== bytes.length
    ) {
      await stored?.stream?.cancel();
      throw cause;
    }
    const verifier = createHash("sha256");
    let size = 0;
    const reader = stored.stream.getReader();
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.byteLength;
        if (size > bytes.length) throw cause;
        verifier.update(item.value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    if (size !== bytes.length || verifier.digest("hex") !== sha256) throw cause;
  }
  return sha256;
}

function withReceipt(
  cursor: Exclude<HollanderstoresDurableCursor, { phase: "initial" }>,
  nativeReceipt: string,
) {
  const result = { ...cursor, nativeReceipt };
  // The ordinary repository supplies its state pathname after this hook.
  if (
    Buffer.byteLength(
      JSON.stringify({ ...result, statePath: "x".repeat(256) }),
    ) > 2048
  )
    throw new Error("No room for a native receipt in the ordinary checkpoint.");
  return result;
}

export async function retainHollanderCheckpoint(
  step: BristolStep,
  before: HollanderstoresDurableCursor,
  next: FetchedDurableSourceChunk<"hollanderstores">,
  card: HollanderCardObservation | undefined,
  knownMakes: Readonly<Record<string, string>> | undefined,
  token: string,
  write = retain,
) {
  if (next.status === "failed" || next.cursor.phase === "initial") return next;
  const previous =
    before.phase === "initial" ? undefined : before.nativeReceipt;
  // A discarded or missing winning link can only be recovered by a new run.
  if (before.phase !== "initial" && !previous && next.status !== "complete")
    return next;

  try {
    if (previous && !card && next.status !== "complete")
      return { ...next, cursor: withReceipt(next.cursor, previous) };
    const closedAt = next.status === "complete" ? Date.now() : null;
    if (next.status === "complete" && (!knownMakes || !next.checkpointState))
      throw new Error(
        "Missing terminal Hollander checkpoint or make observations.",
      );
    let document = null;
    if (card) {
      try {
        const budget = configuredCrawlBudget();
        if (!budget) throw new Error("Missing project archive binding.");
        document = await card.retain(budget, step);
      } catch {
        console.error(
          "Missing Hollander card evidence for step %s attempt %d.",
          step.stepId,
          step.attempt,
        );
      }
    }
    const terminal =
      next.status === "complete"
        ? await write(
            step.runId,
            await compress(
              JSON.stringify({
                checkpoint: next.checkpointState,
                knownMakes,
                vehicles: next.vehicles,
                observedVins: next.observedVins ?? [],
                yards: next.yards,
              }),
            ),
            ".json.gz",
            token,
          )
        : null;
    const link = {
      version: 1,
      source: "hollanderstores",
      step,
      previous: previous ?? null,
      beforeRequests: before.phase === "initial" ? 0 : before.requests,
      requests: next.cursor.requests,
      checksum: next.cursor.checksum,
      expectedCard: card?.identity ?? null,
      document,
      terminal,
      closedAt,
    };
    const nativeReceipt = await write(
      step.runId,
      Buffer.from(JSON.stringify(link)),
      ".json",
      token,
    );
    return { ...next, cursor: withReceipt(next.cursor, nativeReceipt) };
  } catch {
    console.error(
      "Hollander native evidence is incomplete for step %s attempt %d. Its ordinary result can proceed.",
      step.stepId,
      step.attempt,
    );
    return next;
  }
}
