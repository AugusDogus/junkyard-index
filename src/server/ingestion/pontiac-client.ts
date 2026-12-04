import { ingestionValidation } from "./ingestion-validation";
import { Data, Effect } from "effect";
import { z } from "zod";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";
import {
  retainMissingPontiacDetail,
  verifiedProviderUtf8,
} from "./ordinary-provider-receipts";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { pontiacSearchPath, type PontiacQuery } from "./pontiac-catalog";
import { PontiacDetailSchema, PontiacResponses } from "./pontiac-record";
import {
  parsePontiacContact,
  PONTIAC_ORIGIN,
  PONTIAC_YARD,
} from "./pontiac-yard-metadata";
import { ProviderChunkClock } from "./provider-chunk-clock";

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
  allowMissing = false,
) {
  const url = PONTIAC_ORIGIN + path;
  return Effect.gen(function* () {
    return yield* fetchProviderBody({
      url,
      yard: PONTIAC_YARD.code,
      context: "Pontiac " + path,
      requestGate: gate,
      receipt: "native-utf8",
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
          retainMissingPontiacDetail(response);
          return null;
        }
        if (!response.ok) throw new Error("HTTP " + response.status);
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
          undefined,
          undefined,
          verifiedProviderUtf8(response),
        ).catch((cause: unknown) => {
          throw new Error(
            "Unreadable or incomplete Pontiac body: " + String(cause),
          );
        });
      },
    });
  }).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) => new PontiacProviderError({ operation: path, cause }),
    ),
  );
}

function json<T>(
  path: string,
  schema: z.ZodType<T>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const text = yield* request(path, gate, "json");
    return yield* ingestionValidation({
      try: () => schema.parse(JSON.parse(text ?? "")),
      catch: (cause) => new PontiacProviderError({ operation: path, cause }),
    });
  });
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
export const fetchPontiacControls = (gate: ProviderRequestGate) =>
  json("/api/vehicles/recent/105", PontiacResponses.controls, gate);
export const fetchPontiacYears = (gate: ProviderRequestGate) =>
  json("/api/vehicles/years", PontiacResponses.years, gate);
export const fetchPontiacMakes = (year: number, gate: ProviderRequestGate) =>
  json("/api/vehicles/make/" + year, PontiacResponses.makes, gate);
export const fetchPontiacModels = (
  year: number,
  make: string,
  gate: ProviderRequestGate,
) =>
  json(
    "/api/vehicles/model/" + year + "/" + encodeURIComponent(make),
    PontiacResponses.models,
    gate,
  );
export const fetchPontiacSearch = (
  query: PontiacQuery,
  gate: ProviderRequestGate,
) => json(pontiacSearchPath(query), PontiacResponses.search, gate);
export function fetchPontiacDetail(id: number, gate: ProviderRequestGate) {
  const path = "/api/vehicles/" + id;
  return request(path, gate, "json", true).pipe(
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
