import type { HollanderCardObservation } from "./hollanderstores-observation";
import { fetchCrawlDocument } from "./crawl-traffic";
import { ingestionValidation } from "./ingestion-validation";
import { Data, Effect, Either } from "effect";
import { z } from "zod";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
  type ProviderTurnDeferred,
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
function request(
  url: string,
  body: URLSearchParams,
  mime: string,
  gate: ProviderRequestGate,
  maxBodyBytes = 4 * 1024 * 1024,
  yard?: string,
  observe?: HollanderCardObservation,
) {
  const timeoutMs = mime === "text/html" ? 300_000 : 120_000;
  const requireRoom = (backoffMs: number) =>
    Effect.gen(function* () {
      if (
        !(yield* ProviderChunkClock.workFits(
          backoffMs + timeoutMs + Math.max(REQUEST_GAP_MS, WORK_ROOM_MARGIN_MS),
        ))
      )
        return yield* Effect.flip(
          ProviderChunkClock.deferred(new URL(url).host, "allowance"),
        );
    });
  const attempt = Effect.suspend(() => {
    const lifetime = new AbortController();
    const deadline = AbortSignal.timeout(timeoutMs);
    let pending: Promise<string> | null = null;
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
          return await readBoundedResponseText(
            response,
            "Hollander Stores " + url,
            signal,
            maxBodyBytes,
            undefined,
            undefined,
            observe?.received,
          );
        })();
        return pending;
      },
      catch: (cause) =>
        cause instanceof ProviderRefusedDeferred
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
    for (let retries = 0; ; retries++) {
      const outcome = yield* Effect.either(send);
      if (Either.isRight(outcome)) return outcome.right;
      if (retries === 2 || ProviderChunkClock.isDeferral(outcome.left))
        return yield* Effect.fail(outcome.left);
      const backoffMs = 20_000;
      yield* requireRoom(backoffMs);
      yield* Effect.sleep(backoffMs);
    }
  });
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
