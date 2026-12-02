import type { UrgiisChunkReceipt } from "./urgiis-receipt";
import { createHash } from "node:crypto";
import { z } from "zod";
import { configuredCrawlBudget, type CrawlBudget } from "./crawl-permit";
import { crawlTraffic, fetchCrawlDocument } from "./crawl-traffic";
import { permittedCrawlDocument } from "./permitted-yard-get";
import { URGIIS_TENANTS } from "./urgiis-configuration";

export const digestIis = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const empty = digestIis("");
const max = 4 * 1024 * 1024;
const stack = z.enum(["vercel", "cloudflare"]);
type Sender = z.infer<typeof stack>;

export function urgiisOrdinaryConfig() {
  const raw = process.env.URGIIS_ORDINARY_SENDERS;
  if (raw === undefined) return null;
  const { day, senders } = z
    .object({ day: z.string().date(), senders: z.record(z.string(), stack) })
    .strict()
    .parse(JSON.parse(raw));
  if (
    !Object.keys(senders).length ||
    Object.keys(senders).some(
      (yard) => !URGIIS_TENANTS.some((t) => t.yard.code === yard),
    )
  )
    throw new Error(
      "URG ordinary senders must map generic physical yard codes to vercel or cloudflare.",
    );
  const budget = configuredCrawlBudget();
  if (!budget)
    throw new Error(
      "URG ordinary senders require the shared CrawlBudget origin and Vercel credential.",
    );
  return { day, senders, budget };
}
export type UrgiisRun = {
  runId: string;
  schedule: string;
  budget: CrawlBudget;
  senders: Record<string, Sender>;
};
type Reference = {
  position: number;
  stack: Sender;
  yard: string;
  url: string;
  day: string;
  attemptId: string;
  logicalKeySha256: string;
  status: number;
  sha256: string | null;
};

async function bounded(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit)
        throw new Error("URG response exceeds the native byte limit.");
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export function postUrgiisReceipt(
  budget: CrawlBudget,
  path: string,
  body: BodyInit,
  headers: Record<string, string>,
  signal: AbortSignal,
) {
  return crawlTraffic.exit(() =>
    fetch(budget.origin + "/v1/vercel/urgiis/" + path, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal,
      body,
      headers: { ...headers, authorization: "Bearer " + budget.key },
    }),
  );
}

// A workflow redelivery of the same frontier and physical ordinal reuses its
// authority ID. Even after an ambiguous transport failure it cannot send twice.
function attemptId(key: string) {
  return (
    key.slice(0, 8) +
    "-" +
    key.slice(8, 12) +
    "-4" +
    key.slice(13, 16) +
    "-8" +
    key.slice(17, 20) +
    "-" +
    key.slice(20, 32)
  );
}

export class UrgiisReceiptUnavailable extends Error {}

export function captureUrgiisChunk(run: UrgiisRun, cursor: string) {
  const attempts: Reference[] = [];
  let ordinal = 0;
  const document: typeof fetchCrawlDocument = async (url, init, yard) => {
    const sender = yard && run.senders[yard];
    if (!yard || !sender) return fetchCrawlDocument(url, init, yard);
    const day = new Date().toISOString().slice(0, 10);
    if (day !== run.schedule)
      throw new UrgiisReceiptUnavailable(
        "The enrolled URG schedule has ended. Preserve this yard until its next ordinary run.",
      );
    const signal = init.signal;
    if (
      !signal ||
      init.redirect !== "manual" ||
      (init.method ?? "GET") !== "GET" ||
      init.body
    )
      throw new UrgiisReceiptUnavailable(
        "Unsupported ordinary IIS demand. Preserve its checkpoint.",
      );
    const position = ordinal++;
    const logicalKeySha256 = digestIis(
      JSON.stringify([
        "urgiis/v1",
        run.runId,
        cursor,
        position,
        yard,
        url.split("?")[0],
      ]),
    );
    const id = attemptId(
      digestIis(JSON.stringify(["urgiis/v1", run.runId, cursor, position])),
    );
    const base = {
      position,
      stack: sender,
      yard,
      url,
      day,
      attemptId: id,
      logicalKeySha256,
    };
    const session = new Headers(init.headers).get("cookie");
    const native = { runId: run.runId, logicalKeySha256 };
    const input = {
      ...native,
      stack: sender,
      source: "urgiis",
      day,
      attemptId: id,
      method: "GET",
      url,
      requestBodySha256: empty,
      localYards: [yard],
    };
    async function relay(
      operation: "ordinary" | "recover",
      deadline: AbortSignal,
    ) {
      const r = await postUrgiisReceipt(
        run.budget,
        operation,
        JSON.stringify(input),
        {
          "content-type": "application/json",
          ...(operation === "ordinary" &&
            session && { "x-urgiis-session": session }),
        },
        deadline,
      );
      const status = Number(r.headers.get("x-urgiis-status"));
      if (
        r.status !== 200 ||
        r.headers.get("x-urgiis-attempt") !== id ||
        !Number.isInteger(status) ||
        status < 200 ||
        status > 599
      ) {
        await r.body?.cancel();
        throw new Error(
          "Worker did not confirm the origin result (HTTP " + r.status + ").",
        );
      }
      const headers = new Headers();
      for (const [key, value] of r.headers)
        if (key.startsWith("x-origin-")) headers.set(key.slice(9), value);
      const rejected = r.headers.get("x-urgiis-rejected") === "1";
      const bytes = await bounded(r.body, max);
      const hash = r.headers.get("x-urgiis-sha256");
      if (
        !rejected &&
        (status !== 200 || hash !== digestIis(bytes) || !bytes.length)
      )
        throw new Error("Worker document digest or status mismatch.");
      if (!attempts.some((a) => a.attemptId === id))
        attempts.push({ ...base, status, sha256: rejected ? null : hash });
      if (rejected && status === 200)
        throw new Error("Worker rejected the origin HTML or challenge.");
      return new Response(bytes.length ? new Uint8Array(bytes) : null, {
        status,
        headers,
      });
    }
    try {
      if (sender === "cloudflare") return await relay("ordinary", signal);
      return await permittedCrawlDocument(
        run.budget,
        {
          source: "urgiis",
          wire: { method: "GET" },
          destination: {
            kind: "group",
            method: "GET",
            localYards: [yard],
            url,
          },
          native: { ...native, attemptId: id },
        },
        Object.fromEntries(new Headers(init.headers)),
        signal,
        async (r, receipt) => {
          const bytes = await bounded(r.body, max);
          const mime = r.headers
            .get("content-type")
            ?.split(";")[0]
            ?.trim()
            .toLowerCase();
          const eligible =
            r.status === 200 &&
            !r.redirected &&
            r.url === url &&
            mime === "text/html" &&
            !r.headers.has("content-range") &&
            r.headers.get("cf-mitigated")?.toLowerCase() !== "challenge" &&
            bytes.length > 0;
          let hash: string | null = null;
          if (eligible) {
            const sha = digestIis(bytes);
            // Refused archival cannot cause a second provider fetch. The ordinary
            // reader still sees its original body and the day retains a witness gap.
            try {
              const upload = await postUrgiisReceipt(
                run.budget,
                "attempt/" + receipt.id + "/document",
                new Uint8Array(bytes),
                {
                  "content-type": "text/html",
                  "x-native-day": day,
                  "x-native-status": "200",
                  "x-native-method": "GET",
                  "x-native-run": run.runId,
                  "x-native-logical-sha256": logicalKeySha256,
                  "x-native-target": url,
                  "x-native-target-sha256": digestIis(url),
                  "x-native-yards": yard,
                  "x-native-request-sha256": empty,
                  "x-native-sha256": sha,
                },
                AbortSignal.timeout(5000),
              );
              await upload.body?.cancel();
              if (
                upload.status === 204 &&
                upload.headers.get("etag") === '"' + sha + '"'
              )
                hash = sha;
            } catch {
              /* The null digest permanently excludes this attempt from qualification. */
            }
          }
          attempts.push({ ...base, status: r.status, sha256: hash });
          return new Response(bytes.length ? new Uint8Array(bytes) : null, {
            status: r.status,
            headers: r.headers,
          });
        },
      );
    } catch (cause) {
      // A lost response or losing workflow retry may already have a confirmed
      // body. This private read cannot take another yard turn.
      try {
        return await relay("recover", AbortSignal.timeout(5000));
      } catch (recovery) {
        throw new UrgiisReceiptUnavailable(
          "URG " +
            yard +
            " attempt " +
            id +
            " has no confirmed delivery. Reconcile the shared attempt before resuming this checkpoint.",
          { cause: new AggregateError([cause, recovery]) },
        );
      }
    }
  };
  return { document, attempts };
}

export async function saveUrgiisChunk(
  run: UrgiisRun,
  receipt: UrgiisChunkReceipt,
) {
  const body = JSON.stringify(receipt);
  const sha256 = digestIis(body);
  try {
    const response = await postUrgiisReceipt(
      run.budget,
      "chunk",
      body,
      { "content-type": "application/json", "x-urgiis-sha256": sha256 },
      AbortSignal.timeout(5000),
    );
    await response.body?.cancel();
    if (
      response.status === 204 &&
      response.headers.get("etag") === '"' + sha256 + '"'
    )
      return { sha256, size: Buffer.byteLength(body) };
  } catch {
    /* A missing reference in the winning snapshot path holds the candidate run. */
  }
  console.error(
    "URG chunk receipt is unavailable for run %s, frontier %s. Preserve the candidate inventory until its original receipt has been recovered.",
    run.runId,
    receipt.before,
  );
  return undefined;
}
