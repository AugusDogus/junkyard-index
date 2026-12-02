import { createHash, randomUUID } from "node:crypto";
import { configuredCrawlBudget, type CrawlBudget } from "./crawl-permit";
import { crawlTraffic, fetchCrawlDocument } from "./crawl-traffic";
import { permittedCrawlDocument } from "./permitted-yard-get";
import type { Row52DurableCursor } from "./durable-source";
import { observeRow52Socket } from "./row52-wire";

const hash = (input: Uint8Array | string) =>
  createHash("sha256").update(input).digest("hex");
const empty = hash("");
const max = 8 * 1024 * 1024;
type Mode = "observed" | "admitted";
export type Row52Run = { runId: string; day: string };
type Read = {
  kind: "directory" | "vehicles";
  stack: "vercel";
  mode: Mode;
  attemptId: string;
  logicalKeySha256: string;
  url: string;
  localYards: string[];
  receivedAt: number;
  bytes: number;
  sha256: string;
};
type CaptureConfig = { mode: Mode; budget: CrawlBudget };
export function row52CaptureConfig(): CaptureConfig | null {
  const mode = process.env.ROW52_NATIVE_CAPTURE;
  if (mode === undefined) return null;
  if (mode !== "observed" && mode !== "admitted")
    throw new Error(
      "Set ROW52_NATIVE_CAPTURE to observed or admitted, or unset it.",
    );
  const budget = configuredCrawlBudget();
  if (!budget)
    throw new Error(
      "Row52 capture requires the project CrawlBudget origin and Vercel key.",
    );
  return { mode, budget };
}

async function bounded(stream: ReadableStream<Uint8Array> | null) {
  if (!stream) throw new Error("Missing Row52 body.");
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > max)
        throw new Error("Row52 document exceeds the native archive limit.");
      chunks.push(part.value);
    }
    return Buffer.concat(chunks, total);
  } finally {
    // Cancelling one half of a tee waits for the other consumer.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function row52Capture(
  config: CaptureConfig,
  run: Row52Run,
  before: Row52DurableCursor,
) {
  const documents: Read[] = [];
  let complete = true;
  const cursor = {
    afterLocationId: before.afterLocationId,
    locationIds: before.locationIds,
    skip: before.skip,
  };

  function document(ids: readonly number[]): typeof fetchCrawlDocument {
    const index = documents.length;
    const localYards = ids.map(String).sort();
    return async (raw, init, yard) => {
      const url = new URL(raw).href;
      if (
        new URL(url).origin !== "https://api.row52.com" ||
        (init.method ?? "GET") !== "GET" ||
        (init.body !== null && init.body !== undefined) ||
        !init.signal
      )
        throw new Error(
          "Unexpected Row52 document target, method or deadline.",
        );
      const signal = init.signal;
      const logicalKeySha256 = hash(
        JSON.stringify([
          "row52/v1",
          run.runId,
          cursor.afterLocationId,
          cursor.locationIds,
          cursor.skip,
          index,
          url,
        ]),
      );
      async function retain(
        id: string,
        response: Pick<Response, "headers" | "status" | "redirected" | "url">,
        bytes: Buffer,
        receivedAt: number,
        times?: { sentAt: number; finishedAt: number },
      ) {
        const sha256 = hash(bytes);
        if (
          response.status !== 200 ||
          response.redirected ||
          response.url !== url ||
          bytes.length === 0 ||
          response.headers.has("content-range") ||
          response.headers.get("cf-mitigated")?.toLowerCase() === "challenge" ||
          response.headers
            .get("content-type")
            ?.split(";")[0]
            ?.trim()
            .toLowerCase() !== "application/json"
        )
          throw new Error("Row52 returned an ineligible native response.");
        const length = response.headers.get("content-length");
        if (
          length !== null &&
          !response.headers.has("content-encoding") &&
          String(bytes.length) !== length
        )
          throw new Error("Incomplete Row52 response.");
        const upload = await crawlTraffic.exit(() =>
          fetch(
            config.budget.origin +
              "/v1/vercel/row52/attempt/" +
              id +
              "/" +
              (times ? "observed" : "document"),
            {
              method: "POST",
              redirect: "error",
              cache: "no-store",
              signal: AbortSignal.timeout(10000),
              headers: {
                authorization: "Bearer " + config.budget.key,
                "content-type": "application/json",
                "x-native-method": "GET",
                "x-native-status": "200",
                "x-native-day": run.day,
                "x-native-run": run.runId,
                "x-native-logical-sha256": logicalKeySha256,
                "x-native-request-sha256": empty,
                "x-native-target": url,
                "x-native-target-sha256": hash(url),
                "x-native-yards": localYards.join(","),
                "x-native-sha256": sha256,
                ...(times && {
                  "x-native-sent-at": String(times.sentAt),
                  "x-native-received-at": String(receivedAt),
                  "x-native-finished-at": String(times.finishedAt),
                }),
              },
              body: new Uint8Array(bytes),
            },
          ),
        );
        await upload.body?.cancel();
        if (
          upload.status !== 204 ||
          upload.headers.get("etag") !== '"' + sha256 + '"'
        )
          throw new Error("Unconfirmed Row52 archive write.");
        documents.push({
          kind: ids.length ? "vehicles" : "directory",
          stack: "vercel",
          mode: config.mode,
          attemptId: id,
          logicalKeySha256,
          url,
          localYards,
          receivedAt,
          bytes: bytes.length,
          sha256,
        });
      }
      if (config.mode === "admitted")
        return permittedCrawlDocument(
          config.budget,
          {
            source: "row52",
            wire: { method: "GET" },
            destination: { kind: "group", method: "GET", url, localYards },
            native: { runId: run.runId, logicalKeySha256 },
          },
          Object.fromEntries(new Headers(init.headers)),
          signal,
          async (response, receipt) => {
            const bytes = response.body ? await bounded(response.body) : null;
            if (
              response.headers.get("cf-mitigated")?.toLowerCase() ===
              "challenge"
            )
              receipt.markChallenge();
            try {
              if (!bytes) throw new Error("Missing native document.");
              await retain(receipt.id, response, bytes, receipt.receivedAt);
            } catch {
              complete = false;
            }
            return new Response(bytes === null ? null : new Uint8Array(bytes), {
              status: response.status,
              headers: response.headers,
            });
          },
        );
      const { trace, result } = observeRow52Socket(url, () =>
        fetchCrawlDocument(raw, init, yard),
      );
      const response = await result;
      try {
        const bytes = await bounded(response.clone().body);
        if (
          trace.sends !== 1 ||
          trace.status !== response.status ||
          trace.sentAt === undefined ||
          trace.receivedAt === undefined ||
          trace.finishedAt === undefined
        )
          throw new Error("Row52 socket evidence is incomplete.");
        await retain(randomUUID(), response, bytes, trace.receivedAt, {
          sentAt: trace.sentAt,
          finishedAt: trace.finishedAt,
        });
      } catch {
        complete = false;
      }
      return response;
    };
  }
  return {
    document,
    checkpoint: () =>
      complete && documents.length > 0 && documents.length <= 64
        ? documents
        : null,
  };
}
export type Row52Capture = ReturnType<typeof row52Capture>;
