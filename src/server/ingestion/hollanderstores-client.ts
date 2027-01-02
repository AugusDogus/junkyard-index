import type { HollanderCardObservation } from "./hollanderstores-observation";
import { fetchCrawlDocument } from "./crawl-traffic";
import { ingestionValidation } from "./ingestion-validation";
import { Data, Effect, Either } from "effect";
import { z } from "zod";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
  ProviderTurnDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";
import {
  parseRetryAfterMs,
  type ProviderRequestGate,
} from "./provider-http-client";
import { readBoundedResponseText } from "./ipullupull-response-text";
import {
  hollanderstoresUsesPaging,
  type HollanderstoresYard,
} from "./hollanderstores-yard-metadata";
import { hollanderstoresVin } from "./hollanderstores-vin";
import { hollanderstoresBodyLimit } from "./hollanderstores-limits";
import {
  createHollanderstoresCardStreamParser,
  parseHollanderstoresRoster,
  type HollanderstoresRosterSlice,
} from "./hollanderstores-parser";
import seed from "./hollanderstores-vpic-seed.json";

// Verified NHTSA batch responses, November 15-17, 2026. The seed also
// lets us report known native-make conflicts without decoding populated rows.
export const hollanderstoresSeed: Readonly<Record<string, string>> = seed;
export class HollanderstoresProviderError extends Data.TaggedError(
  "HollanderstoresProviderError",
)<{ operation: string; cause: unknown }> {
  override get message() {
    return `Hollander Stores ${this.operation}: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}. Previous inventory and the last validated checkpoint are preserved. Inspect the response before resuming.`;
  }
}
export type HollanderstoresRequestError =
  | HollanderstoresProviderError
  | ProviderTurnDeferred
  | ProviderRefusedDeferred;

export const HOLLANDERSTORES_REQUEST_CONCURRENCY = 4;
// Stay well inside Cloudflare's 240 s CONTAINER_CHUNK_TIMEOUT (and our 180 s
// chunk wall limit) while leaving generous headroom over the slowest verified
// live card roster (Stricker ~48 MiB in ~72 s).
export const HOLLANDERSTORES_HTML_TIMEOUT_MS = 120_000;
export const HOLLANDERSTORES_VPIC_TIMEOUT_MS = 60_000;
export const HOLLANDERSTORES_503_RETRY_DELAY_MS = 5_000;
const HOLLANDERSTORES_503_MAX_RETRY_DELAY_MS = 20_000;
const REQUEST_GAP_MS = 500;
const WORK_ROOM_MARGIN_MS = 3_000;
const HOLLANDERSTORES_REFUSAL_COOLDOWN = {
  delayMs: 5 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const;
const permits = Effect.runSync(
  Effect.makeSemaphore(HOLLANDERSTORES_REQUEST_CONCURRENCY),
);
export const hollanderstoresRequestGate: ProviderRequestGate = (request) =>
  permits.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep(REQUEST_GAP_MS))),
  );
export function hollanderstoresAttempt<A>(operation: string, run: () => A) {
  return ingestionValidation({
    try: run,
    catch: (cause) => new HollanderstoresProviderError({ operation, cause }),
  });
}

class HollanderstoresParseFailure {
  constructor(readonly cause: unknown) {}
}

async function readAndParseCardStream(
  response: Response,
  context: string,
  signal: AbortSignal,
  maxBodyBytes: number,
  yard: HollanderstoresYard,
): Promise<HollanderstoresRosterSlice> {
  if (!response.body)
    throw new Error(`${context} has no body; retry the request.`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parser = createHollanderstoresCardStreamParser(yard);
  let bytes = 0;
  const read = async () => {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBodyBytes) {
        throw new ProviderFailure({
          context,
          fault: { kind: "oversize", limitBytes: maxBodyBytes },
        });
      }
      let piece: string;
      try {
        piece = decoder.decode(chunk.value, { stream: true });
      } catch (cause) {
        throw new ProviderFailure({
          context,
          fault: {
            kind: "malformed-encoding",
            receivedBytes: bytes,
            detail: cause instanceof Error ? cause.message : String(cause),
          },
        });
      }
      try {
        parser.write(piece);
      } catch (cause) {
        throw new HollanderstoresParseFailure(cause);
      }
    }
    const length = response.headers.get("content-length");
    if (
      length !== null &&
      !response.headers.has("content-encoding") &&
      (!/^\d+$/.test(length) || Number(length) !== bytes)
    ) {
      throw new ProviderFailure({
        context,
        fault: {
          kind: "truncated",
          evidence: "content-length",
          receivedBytes: bytes,
          declaredLength: length,
        },
      });
    }
    let tail: string;
    try {
      tail = decoder.decode();
    } catch (cause) {
      throw new ProviderFailure({
        context,
        fault: {
          kind: "malformed-encoding",
          receivedBytes: bytes,
          detail: cause instanceof Error ? cause.message : String(cause),
        },
      });
    }
    try {
      parser.write(tail);
      return parser.finish();
    } catch (cause) {
      throw new HollanderstoresParseFailure(cause);
    }
  };
  let abort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    signal.throwIfAborted();
    return await Promise.race([read(), aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

function requestWithConsumer<A>(
  url: string,
  body: URLSearchParams,
  mime: string,
  gate: ProviderRequestGate,
  consume: (response: Response, signal: AbortSignal) => Promise<A>,
  yard?: string,
  observe?: HollanderCardObservation,
): Effect.Effect<A, HollanderstoresRequestError | HollanderstoresParseFailure> {
  const timeoutMs =
    mime === "text/html"
      ? HOLLANDERSTORES_HTML_TIMEOUT_MS
      : HOLLANDERSTORES_VPIC_TIMEOUT_MS;
  const hasRoom = (backoffMs: number) =>
    ProviderChunkClock.workFits(
      backoffMs + timeoutMs + Math.max(REQUEST_GAP_MS, WORK_ROOM_MARGIN_MS),
    );
  const requireRoom = (backoffMs: number) =>
    Effect.gen(function* () {
      if (!(yield* hasRoom(backoffMs)))
        return yield* Effect.flip(
          ProviderChunkClock.deferred(new URL(url).host, "allowance"),
        );
    });
  const attempt = Effect.suspend(() => {
    const lifetime = new AbortController();
    const deadline = AbortSignal.timeout(timeoutMs);
    let pending: Promise<A> | null = null;
    return Effect.tryPromise({
      try: (interrupted) => {
        const signal = AbortSignal.any([
          interrupted,
          lifetime.signal,
          deadline,
        ]);
        pending = (async () => {
          const response = await (observe?.dispatch ?? fetchCrawlDocument)(
            url,
            {
              method: "POST",
              body,
              redirect: "manual",
              signal,
              headers: {
                "User-Agent":
                  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
                Accept: mime,
                "Accept-Language": "en-US,en;q=0.9",
                "Content-Type": "application/x-www-form-urlencoded",
              },
            },
            yard,
          );
          if (
            response.status !== 200 ||
            response.redirected ||
            (response.url && response.url !== url) ||
            response.headers.has("content-range") ||
            response.headers
              .get("content-type")
              ?.split(";")[0]
              ?.trim()
              .toLowerCase() !== mime
          ) {
            const retryHeader = response.headers.get("retry-after");
            await response.body?.cancel();
            if (response.status === 429 || response.status === 503) {
              const parsed =
                retryHeader === null
                  ? null
                  : parseRetryAfterMs(retryHeader, Date.now());
              const retryAfterMs =
                parsed !== null && Number.isFinite(parsed) && parsed > 0
                  ? Math.min(parsed, 24 * 60 * 60 * 1000)
                  : null;
              throw new ProviderRefusedDeferred({
                failure: new ProviderFailure({
                  context: `Hollander Stores ${url}`,
                  fault:
                    response.status === 429
                      ? { kind: "rate-limited", status: 429, retryAfterMs }
                      : {
                          kind: "origin-unavailable",
                          status: response.status,
                          retryAfterMs,
                        },
                }),
                cooldown: HOLLANDERSTORES_REFUSAL_COOLDOWN,
              });
            }
            throw new Error(
              `Expected complete HTTP 200 ${mime}; received ${response.status}`,
            );
          }
          return await consume(response, signal);
        })();
        return pending;
      },
      catch: (cause) =>
        cause instanceof ProviderRefusedDeferred ||
        cause instanceof HollanderstoresParseFailure
          ? cause
          : new HollanderstoresProviderError({ operation: url, cause }),
    }).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          lifetime.abort();
          if (pending)
            await pending.then(
              () => undefined,
              () => undefined,
            );
        }),
      ),
      Effect.timeoutFail({
        duration: `${timeoutMs} millis`,
        onTimeout: () =>
          new HollanderstoresProviderError({
            operation: url,
            cause: `Combined transport/body deadline exceeded ${timeoutMs / 1000} seconds`,
          }),
      }),
    );
  });
  // Time spent waiting for the shared permit can consume the attempt's room.
  const send = gate(Effect.zipRight(requireRoom(0), attempt));
  return Effect.gen(function* () {
    let lastYardFailure: HollanderstoresRequestError | null = null;
    for (let retries = 0; ; retries++) {
      const outcome = yield* Effect.either(send);
      if (Either.isRight(outcome)) return outcome.right;
      const err = outcome.left;
      if (err instanceof HollanderstoresParseFailure)
        return yield* Effect.fail(err);
      if (ProviderChunkClock.isDeferral(err)) {
        // HTTP 503 on a single yard gets one short bounded retry when room
        // fits in the chunk so a brief blip recovers instead of preserving
        // the yard for the whole day.
        if (
          yard !== undefined &&
          err instanceof ProviderRefusedDeferred &&
          err.failure.fault.kind === "origin-unavailable"
        ) {
          lastYardFailure = err;
          if (retries >= 1) return yield* Effect.fail(err);
          const retryAfterMs = err.failure.fault.retryAfterMs;
          const backoffMs =
            retryAfterMs !== null
              ? Math.max(HOLLANDERSTORES_503_RETRY_DELAY_MS, retryAfterMs)
              : HOLLANDERSTORES_503_RETRY_DELAY_MS;
          if (
            backoffMs > HOLLANDERSTORES_503_MAX_RETRY_DELAY_MS ||
            !(yield* hasRoom(backoffMs))
          )
            return yield* Effect.fail(err);
          yield* Effect.sleep(backoffMs);
          continue;
        }
        // If a previous attempt for this yard already failed and waiting for
        // the retry permit exhausted chunk allowance, surface the yard's own
        // failure so the connector isolates it instead of deferring forever.
        if (
          yard !== undefined &&
          lastYardFailure !== null &&
          err instanceof ProviderTurnDeferred
        )
          return yield* Effect.fail(lastYardFailure);
        return yield* Effect.fail(err);
      }
      if (yard !== undefined) lastYardFailure = err;
      if (retries === 2) return yield* Effect.fail(err);
      const backoffMs = 20_000;
      if (!(yield* hasRoom(backoffMs))) {
        // When a yard request was actually sent and timed out or returned 5xx,
        // do not discard that failure behind a chunk-allowance deferral that
        // would loop on the same broken yard across every subsequent chunk.
        if (yard !== undefined) return yield* Effect.fail(err);
        return yield* Effect.flip(
          ProviderChunkClock.deferred(new URL(url).host, "allowance"),
        );
      }
      yield* Effect.sleep(backoffMs);
    }
  });
}

function request(
  url: string,
  body: URLSearchParams,
  mime: string,
  gate: ProviderRequestGate,
  maxBodyBytes = 4 * 1024 * 1024,
  yard?: string,
  observe?: HollanderCardObservation,
): Effect.Effect<string, HollanderstoresRequestError> {
  return requestWithConsumer(
    url,
    body,
    mime,
    gate,
    (response, signal) =>
      readBoundedResponseText(
        response,
        "Hollander Stores " + url,
        signal,
        maxBodyBytes,
        undefined,
        undefined,
        observe?.received,
      ),
    yard,
    observe,
  ).pipe(
    Effect.catchIf(
      (error): error is HollanderstoresParseFailure =>
        error instanceof HollanderstoresParseFailure,
      (error) =>
        Effect.fail(
          new HollanderstoresProviderError({
            operation: url,
            cause: error.cause,
          }),
        ),
    ),
  );
}
export function fetchHollanderstoresPage(
  yard: HollanderstoresYard,
  gate = hollanderstoresRequestGate,
  pageNumber = 1,
  observe?: HollanderCardObservation,
) {
  return request(
    yard.websiteUrl +
      "VehicleDealerSearch" +
      (hollanderstoresUsesPaging(yard) ? `?page=${pageNumber}` : ""),
    new URLSearchParams({
      hdnChangeDisplay: hollanderstoresUsesPaging(yard) ? "list" : "card",
    }),
    "text/html",
    gate,
    hollanderstoresBodyLimit(yard.code),
    yard.code,
    observe,
  );
}

/**
 * Fetches and incrementally parses a Hollander Stores roster page directly
 * from the HTTP response body stream so large card rosters (up to 50 MiB)
 * never materialize a full-document UTF-16 string in memory.
 */
export function fetchAndParseHollanderstoresPage(
  yard: HollanderstoresYard,
  gate = hollanderstoresRequestGate,
  pageNumber = 1,
): Effect.Effect<HollanderstoresRosterSlice, HollanderstoresRequestError> {
  const paged = hollanderstoresUsesPaging(yard);
  const url =
    yard.websiteUrl +
    "VehicleDealerSearch" +
    (paged ? `?page=${pageNumber}` : "");
  const body = new URLSearchParams({
    hdnChangeDisplay: paged ? "list" : "card",
  });
  const maxBodyBytes = hollanderstoresBodyLimit(yard.code);
  return requestWithConsumer(
    url,
    body,
    "text/html",
    gate,
    async (response, signal) => {
      if (paged) {
        const raw = await readBoundedResponseText(
          response,
          "Hollander Stores " + url,
          signal,
          maxBodyBytes,
        );
        try {
          return parseHollanderstoresRoster(raw, yard, pageNumber);
        } catch (cause) {
          throw new HollanderstoresParseFailure(cause);
        }
      }
      if (pageNumber !== 1)
        throw new HollanderstoresParseFailure(
          new Error("Hollander Stores card view cannot be paged"),
        );
      return readAndParseCardStream(
        response,
        "Hollander Stores " + url,
        signal,
        maxBodyBytes,
        yard,
      );
    },
    yard.code,
  ).pipe(
    Effect.catchIf(
      (error): error is HollanderstoresParseFailure =>
        error instanceof HollanderstoresParseFailure,
      (error) =>
        hollanderstoresAttempt("complete native card view " + yard.code, () => {
          throw error.cause;
        }),
    ),
  );
}
export const HOLLANDERSTORES_VPIC_URL =
  "https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/";
const responseSchema = z.object({
  Count: z.number().int(),
  Results: z
    .array(
      z.object({
        VIN: z.string(),
        Make: z.string().nullable(),
        ErrorCode: z.string(),
      }),
    )
    .max(50),
});
export function decodeHollanderstoresBatch(
  vins: readonly string[],
  gate = hollanderstoresRequestGate,
) {
  return Effect.gen(function* () {
    yield* hollanderstoresAttempt("VIN batch inputs", () => {
      if (
        !vins.length ||
        vins.length > 50 ||
        new Set(vins).size !== vins.length ||
        vins.some((vin) => hollanderstoresVin(vin) !== vin)
      )
        throw new Error("vPIC requires 1-50 unique check-digit-valid VINs");
    });
    const raw = yield* request(
      HOLLANDERSTORES_VPIC_URL,
      new URLSearchParams({ format: "json", data: vins.join(";") }),
      "application/json",
      gate,
    );
    return yield* hollanderstoresAttempt("VIN batch response", () => {
      const response = responseSchema.parse(JSON.parse(raw));
      if (
        response.Count !== vins.length ||
        response.Results.length !== vins.length ||
        new Set(response.Results.map((row) => row.VIN)).size !== vins.length ||
        response.Results.some((row) => !vins.includes(row.VIN))
      )
        throw new Error("vPIC returned missing, duplicate or foreign VINs");
      return Object.fromEntries(
        vins.map((vin) => {
          const row = response.Results.find((row) => row.VIN === vin);
          const make = row?.Make?.trim();
          // A partial decode may still publish a valid make. Never use an empty or placeholder value.
          return [
            vin,
            make && !/^(?:unknown|none|other|n\/?a|null|0+)$/i.test(make)
              ? make
              : null,
          ];
        }),
      );
    });
  });
}
