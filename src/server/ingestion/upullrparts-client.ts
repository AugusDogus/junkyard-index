import { findUpullRPartsYard } from "./upullrparts-yard-metadata";
import { Data, Schema } from "effect";
import { withCrawlYard, type fetchCrawlDocument } from "./crawl-traffic";
import { IngestionProxy } from "./ingestion-proxy";
import {
  fetchProviderJson,
  type ProviderRequestGate,
} from "./provider-http-client";
import { ProviderChunkClock } from "./provider-chunk-clock";

export const UPULLRPARTS_INVENTORY_URL = "https://upullrparts.com/inventory/";
export const UPULLRPARTS_API_URL =
  "https://upullrparts.com/wp-admin/admin-ajax.php";

export class UpullRPartsProviderError extends Data.TaggedError(
  "UpullRPartsProviderError",
)<{
  cause: unknown;
}> {
  override get message() {
    return `U Pull R Parts catalog: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`;
  }
}

const optionalText = Schema.optional(Schema.NullOr(Schema.String));
export const UpullRPartsVehicleSchema = Schema.Struct({
  Store: Schema.Number.pipe(Schema.int(), Schema.positive()),
  VIN: optionalText,
  Year: Schema.optional(Schema.NullOr(Schema.Number)),
  Model: optionalText,
  Color: optionalText,
  StockNumber: optionalText,
  Row: Schema.optional(
    Schema.NullOr(Schema.Union(Schema.Number, Schema.String)),
  ),
  DateSetData: optionalText,
});
export type UpullRPartsVehicle = Schema.Schema.Type<
  typeof UpullRPartsVehicleSchema
>;

export const UPULLRPARTS_MAX_MAKES = 64;
export const UPULLRPARTS_MAX_CATALOG_RECORDS = 20_000;
const providerLabel = Schema.String.pipe(
  Schema.maxLength(100),
  Schema.filter((value) => value.trim().length > 0),
);
export const UpullRPartsMakesSchema = Schema.Array(providerLabel).pipe(
  Schema.minItems(1),
  Schema.maxItems(UPULLRPARTS_MAX_MAKES),
);
export const UpullRPartsModelsSchema = Schema.Array(providerLabel).pipe(
  Schema.maxItems(500),
);

/** One send. The shared dispatch resends a request whose proxy tunnel broke,
 * and fetch resends a POST on a 307 or 308 redirect; either would spend a
 * search's token twice and return an empty list. */
const sendOnce: typeof fetchCrawlDocument = (url, init, yard, proxy) =>
  withCrawlYard(url, yard, () =>
    fetch(
      url,
      IngestionProxy.requestInit({ ...init, redirect: "error" }, proxy),
    ),
  );

function fetchUpullRPartsJson<A, I>(
  apiAction: "getMakes" | "getModels" | "getVehicles",
  params: Record<string, string>,
  schema: Schema.Schema<A, I>,
  options: {
    proxy: string | undefined;
    requestGate?: ProviderRequestGate;
    retryLimit?: number;
    dispatch?: typeof fetchCrawlDocument;
  },
) {
  return fetchProviderJson({
    url: UPULLRPARTS_API_URL,
    proxy: options.proxy,
    dispatch: options.dispatch,
    // Native site 1 pools both Minnesota yards. Site 3 is exclusively Toledo.
    yard:
      apiAction === "getVehicles" && params.site === "3"
        ? findUpullRPartsYard(3)?.code
        : undefined,
    context: `U Pull R Parts ${apiAction} ${JSON.stringify(
      Object.fromEntries(
        Object.entries(params).filter(([name]) => name !== "turnstileToken"),
      ),
    )}`,
    method: "POST",
    // The shared legacy browser UA receives HTTP 403 here. Identify the
    // actual client instead; this public endpoint accepts this agent.
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "JunkyardIndex/1.0",
    },
    body: new URLSearchParams({
      action: "doAaaApiCall",
      apiAction,
      ...params,
    }).toString(),
    schema,
    onResponse: (response) => {
      if (
        response.status === 206 ||
        response.headers.has("content-range") ||
        response.headers.has("link")
      ) {
        throw new Error(
          `U Pull R Parts ${apiAction} returned a partial or linked response; verify its pagination before accepting this catalog or make mapping`,
        );
      }
    },
    requestGate: options.requestGate,
    retry: {
      retryLimit: options.retryLimit ?? 2,
      retryNetworkErrors: false,
      jitter: false,
    },
  }).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) => new UpullRPartsProviderError({ cause }),
    ),
  );
}

/**
 * One getVehicles search with a Turnstile token from a browser: arrivals
 * (`DateSetData`) from `beginDate` to `endDate`, inclusive `YYYY-MM-DD` ("" is
 * open), at one location, of `makes` when given ("" or "0" is any make); the
 * dates and make combine with AND, and model and year are any. Any IP may
 * spend a token, but each verifies once: a repeated or rejected token, like a
 * blocked IP, returns an empty list with HTTP 200, so the request is never
 * retried with it.
 */
export function fetchUpullRPartsVehicles(
  params: Readonly<{
    site: string;
    beginDate: string;
    endDate: string;
    makes?: string;
  }>,
  turnstileToken: string,
  proxy?: string,
) {
  return fetchUpullRPartsJson(
    "getVehicles",
    {
      site: params.site,
      makes: params.makes ?? "",
      models: "0",
      years: "0",
      beginDate: params.beginDate,
      endDate: params.endDate,
      turnstileToken,
    },
    Schema.Array(Schema.Unknown),
    { proxy, retryLimit: 0, dispatch: sendOnce },
  );
}

export function fetchUpullRPartsMakes(
  requestGate: ProviderRequestGate,
  proxy?: string,
) {
  return fetchUpullRPartsJson("getMakes", {}, UpullRPartsMakesSchema, {
    requestGate,
    proxy,
  });
}

export function fetchUpullRPartsModels(
  make: string,
  requestGate: ProviderRequestGate,
  proxy?: string,
) {
  return fetchUpullRPartsJson(
    "getModels",
    { Make: make, ModelYear: "0" },
    UpullRPartsModelsSchema,
    { requestGate, proxy },
  );
}
