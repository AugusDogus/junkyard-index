import { ingestionValidation } from "./ingestion-validation";
import { Data, Effect } from "effect";
import { z } from "zod";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import {
  PontiacModelSchema,
  PontiacNameSchema,
  PontiacYearSchema,
  pontiacSearchPath,
  type PontiacQuery,
} from "./pontiac-catalog";
import {
  PontiacControlSchema,
  PontiacDetailSchema,
  PontiacSearchSchema,
} from "./pontiac-record";
import {
  parsePontiacContact,
  PONTIAC_ORIGIN,
  PONTIAC_YARD,
} from "./pontiac-yard-metadata";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";

const PONTIAC_MID_CRAWL_403_COOLDOWN = {
  delayMs: 15 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const;
const PONTIAC_REFUSAL_COOLDOWN = {
  delayMs: 5 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const;

export class PontiacProviderError extends Data.TaggedError(
  "PontiacProviderError",
)<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    return (
      "Pontiac " +
      this.operation +
      ": " +
      (this.cause instanceof Error ? this.cause.message : String(this.cause)) +
      ". No advanced checkpoint accepted; retain the previous inventory and retry the last checkpoint after inspecting the response."
    );
  }
}

function request(
  path: string,
  gate: ProviderRequestGate,
  kind: "html" | "json",
  options: { allowMissing?: boolean; deferHttp403?: boolean } = {},
) {
  const { allowMissing = false, deferHttp403 = false } = options;
  const url = PONTIAC_ORIGIN + path;
  return Effect.gen(function* () {
    return yield* fetchProviderBody({
      url,
      yard: PONTIAC_YARD.code,
      context: "Pontiac " + path,
      requestGate: gate,
      headers: {
        "User-Agent": "JunkyardIndex/1.0",
        Accept: kind === "json" ? "application/json" : "text/html",
      },
      retry: {
        timeoutMs: 20_000,
        retryLimit: 2,
        retryNetworkErrors: false,
        jitter: false,
      },
      onResponse: (r) => {
        if (r.status === 206 || r.headers.has("content-range"))
          throw new Error(
            "Partial Pontiac response cannot establish completeness",
          );
        if (r.url && r.url !== url)
          throw new Error(
            "Pontiac endpoint redirected away from its verified destination",
          );
      },
      read: async (response, signal) => {
        if (response.status === 404 && allowMissing) {
          await response.body?.cancel();
          return null;
        }
        const cfRay = response.headers.get("cf-ray")?.trim();
        const cfRayDetail = cfRay ? ` (cf-ray=${cfRay})` : "";
        if (response.status === 403 && deferHttp403) {
          await response.body?.cancel();
          throw new ProviderNotReadyDeferred({
            provider: "Pontiac " + path,
            detail: `HTTP 403 mid-crawl rate limit or temporary challenge${cfRayDetail}; backing off before resuming the last validated checkpoint.`,
            cooldown: PONTIAC_MID_CRAWL_403_COOLDOWN,
          });
        }
        if (!response.ok)
          throw new Error(`HTTP ${response.status}${cfRayDetail}`);
        const mime = response.headers
          .get("content-type")
          ?.split(";")[0]
          ?.trim()
          .toLowerCase();
        if (mime !== (kind === "json" ? "application/json" : "text/html"))
          throw new Error("Unexpected Pontiac content type " + mime);
        return readIPullUPullResponseText(
          response,
          "Pontiac " + path,
          signal,
        ).catch((cause: unknown) => {
          throw new Error(
            "Unreadable or incomplete Pontiac body: " + String(cause),
          );
        });
      },
    });
  }).pipe(
    ProviderChunkClock.wrapFailure((cause) => {
      if (
        cause instanceof ProviderFailure &&
        cause.refusal !== null &&
        (cause.refusal.status === 429 || cause.refusal.status === 503)
      ) {
        return new ProviderRefusedDeferred({
          failure: cause,
          cooldown: PONTIAC_REFUSAL_COOLDOWN,
        });
      }
      return new PontiacProviderError({ operation: path, cause });
    }),
  );
}

function json<T>(
  path: string,
  schema: z.ZodType<T>,
  gate: ProviderRequestGate,
  deferHttp403 = false,
) {
  return Effect.gen(function* () {
    const text = yield* request(path, gate, "json", { deferHttp403 });
    return yield* ingestionValidation({
      try: () => schema.parse(JSON.parse(text ?? "")),
      catch: (cause) => new PontiacProviderError({ operation: path, cause }),
    });
  });
}

function distinct<T>(
  schema: z.ZodType<T>,
  cap: number,
  key: (entry: T) => string | number,
) {
  return z
    .array(schema)
    .max(cap - 1)
    .refine(
      (rows) => new Set(rows.map(key)).size === rows.length,
      "Repeated Pontiac directory or donor identity",
    );
}

export function fetchPontiacYard(gate: ProviderRequestGate) {
  return request("/used-car-parts-pontiac", gate, "html").pipe(
    Effect.flatMap((html) =>
      ingestionValidation({
        try: () => parsePontiacContact(html ?? ""),
        catch: (cause) =>
          new PontiacProviderError({
            operation: "official yard metadata",
            cause,
          }),
      }),
    ),
  );
}
export const fetchPontiacControls = (
  gate: ProviderRequestGate,
  deferHttp403 = false,
) =>
  json(
    "/api/vehicles/recent/105",
    distinct(PontiacControlSchema, 100, (c) => c.vehicleID).refine(
      (rows) => rows.length > 0,
      "Missing positive controls",
    ),
    gate,
    deferHttp403,
  );
export const fetchPontiacYears = (
  gate: ProviderRequestGate,
  deferHttp403 = false,
) =>
  json(
    "/api/vehicles/years",
    distinct(
      z.object({ modelYear: PontiacYearSchema }),
      150,
      (y) => y.modelYear,
    ).refine((rows) => rows.length > 0, "Missing native years"),
    gate,
    deferHttp403,
  );
export const fetchPontiacMakes = (
  year: number,
  gate: ProviderRequestGate,
  deferHttp403 = false,
) =>
  json(
    "/api/vehicles/make/" + year,
    distinct(
      z.object({ vehicleMake: PontiacNameSchema }),
      150,
      (m) => m.vehicleMake,
    ),
    gate,
    deferHttp403,
  );
export const fetchPontiacModels = (
  year: number,
  make: string,
  gate: ProviderRequestGate,
  deferHttp403 = false,
) =>
  json(
    "/api/vehicles/model/" + year + "/" + encodeURIComponent(make),
    distinct(PontiacModelSchema, 300, (m) =>
      JSON.stringify([m.hollanderModel, m.trueModel, m.mmdCD, m.mmdCategory]),
    ),
    gate,
    deferHttp403,
  );
export const fetchPontiacSearch = (
  query: PontiacQuery,
  gate: ProviderRequestGate,
  deferHttp403 = false,
) =>
  json(
    pontiacSearchPath(query),
    distinct(PontiacSearchSchema, 100, (d) => d.vehicleID),
    gate,
    deferHttp403,
  );
export function fetchPontiacDetail(
  id: number,
  gate: ProviderRequestGate,
  deferHttp403 = false,
) {
  const path = "/api/vehicles/" + id;
  return request(path, gate, "json", { allowMissing: true, deferHttp403 }).pipe(
    Effect.flatMap((text) =>
      text === null
        ? Effect.succeed(null)
        : ingestionValidation({
            try: () => PontiacDetailSchema.parse(JSON.parse(text)),
            catch: (cause) =>
              new PontiacProviderError({ operation: path, cause }),
          }),
    ),
  );
}
