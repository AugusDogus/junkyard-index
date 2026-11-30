import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { BristolRun, BristolUuid } from "./bristol-run";
import { ALSHNED_MAX_BYTES } from "./alshned-parser";
import { crawlTraffic } from "./crawl-traffic";
import type { CrawlBudget } from "./crawl-permit";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";

const Receipt = z.object({
  attempt: BristolUuid,
  bytes: z
    .string()
    .regex(/^[1-9]\d{0,6}$/)
    .transform(Number)
    .pipe(z.number().int().max(ALSHNED_MAX_BYTES)),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});

async function verifiedBytes(
  response: Response,
  length: number,
  digest: string,
  signal: AbortSignal,
) {
  if (!response.body)
    throw new Error(
      "Bristol observation has no body. Keep the current checkpoint.",
    );
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const hash = createHash("sha256");
  let count = 0;
  const abort = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      count += chunk.value.byteLength;
      if (count > length) break;
      chunks.push(chunk.value);
      hash.update(chunk.value);
    }
    if (count !== length || hash.digest("hex") !== digest)
      throw new Error(
        "Bristol observation byte count or digest differs. Keep the current checkpoint and reconcile the receipt.",
      );
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks, count),
    );
  } finally {
    signal.removeEventListener("abort", abort);
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

export async function readBristolObservation(
  budget: CrawlBudget,
  run: BristolRun,
  ordinal: number,
  url: string,
  signal: AbortSignal,
): Promise<string> {
  BristolRun.parse(run);
  z.number().int().min(0).max(26000).parse(ordinal);
  const payload = JSON.stringify({ ...run, ordinal, url });
  for (let poll = 0; poll < 8; poll++) {
    if (poll) await delay(2000, undefined, { signal });
    const response = await crawlTraffic.exit(() =>
      fetch(budget.origin + "/v1/vercel/bristol/document", {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        signal,
        headers: {
          authorization: "Bearer " + budget.key,
          "content-type": "application/json",
          "accept-encoding": "identity",
        },
        body: payload,
      }),
    );
    const headers = response.headers;
    if (response.status === 202) {
      await response.body?.cancel();
      continue;
    }
    const receipt = Receipt.safeParse({
      attempt: headers.get("x-bristol-attempt"),
      bytes: headers.get("content-length"),
      digest: headers.get("x-bristol-sha256"),
    });
    if (
      response.status !== 200 ||
      response.redirected ||
      headers.has("content-range") ||
      headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
        "text/html" ||
      headers.get("x-bristol-run") !== run.runId ||
      headers.get("x-bristol-day") !== run.day ||
      headers.get("x-bristol-ordinal") !== String(ordinal) ||
      headers.get("x-bristol-url") !== url ||
      !receipt.success
    ) {
      await response.body?.cancel();
      throw new Error(
        `Bristol observation ${run.day} ordinal ${ordinal} was unavailable or contradicted its request (HTTP ${response.status}). Keep the saved checkpoint and reconcile the paired run.`,
      );
    }
    return verifiedBytes(
      response,
      receipt.data.bytes,
      receipt.data.digest,
      signal,
    );
  }
  throw new ProviderNotReadyDeferred({
    provider: "Bristol shared observation",
    detail: `waiting on ${run.day} ordinal ${ordinal}`,
  });
}
