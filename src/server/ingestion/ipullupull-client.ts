import { parse } from "csv-parse/sync";
import { Data, Effect, Schema } from "effect";
import {
  IPULLUPULL_MAX_RESPONSE_BYTES,
  readIPullUPullResponseText,
} from "./ipullupull-response-text";
import { ProviderChunkClock } from "./provider-chunk-clock";
import {
  fetchProviderBody,
  type ProviderRequestGate,
  type ProviderRetryPolicy,
} from "./provider-http-client";

import { verifiedProviderUtf8 } from "./ordinary-provider-receipts";
import {
  IPULLUPULL_EXPORT_URL,
  IPULLUPULL_MAX_CATALOG_RECORDS,
} from "./ipullupull-controls";
export {
  IPULLUPULL_EXPORT_URL,
  IPULLUPULL_INVENTORY_URL,
  IPULLUPULL_MAX_CATALOG_RECORDS,
} from "./ipullupull-controls";
export const IPULLUPULL_MAX_CATALOG_BYTES = IPULLUPULL_MAX_RESPONSE_BYTES;

/**
 * The host answers HTTP 429 after about 40 to 50 requests of a crawl
 * (production Nov 20 and Nov 27, 2026), and the limit can last hours. Retrying
 * the request, or rerunning the step, only sends more requests into it, so a
 * 429 is not retried here: the shared client defers the whole atomic chunk
 * (about 51 requests), and the source crawls again an hour later. A second
 * refusal ends the attempt: saved-search alerts wait for every source's last
 * daily attempt. Origin 502/503/504 still retry, and a timeout keeps its step
 * retry rather than waiting out the rate-limit hour.
 */
export const IPULLUPULL_REQUEST_RETRY = {
  retryLimit: 2,
  retryNetworkErrors: false,
  jitter: false,
  retryableStatusCodes: [502, 503, 504],
  deferStatuses: [429],
  deferTimeouts: false,
  cooldown: { delayMs: 60 * 60_000, doubling: false, limitMs: 60 * 60_000 },
} as const satisfies Partial<ProviderRetryPolicy>;

export class IPullUPullProviderError extends Data.TaggedError(
  "IPullUPullProviderError",
)<{
  cause: unknown;
}> {
  override get message() {
    return `iPull-uPull catalog: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`;
  }
}

export const IPullUPullRecordSchema = Schema.Struct({
  "Stock Number": Schema.String,
  Status: Schema.String,
  "Yard Date": Schema.String,
  "Yard City": Schema.String,
  Year: Schema.String,
  Make: Schema.String,
  Model: Schema.String,
  "Vehicle Row": Schema.String,
  Color: Schema.String,
  Vin: Schema.String,
  Transmission: Schema.String,
  Engine: Schema.String,
});
export type IPullUPullRecord = Schema.Schema.Type<
  typeof IPullUPullRecordSchema
>;

export function parseIPullUPullCsv(text: string) {
  return Effect.try({
    try: () => {
      // The exporter terminates every record. A missing final newline can mean
      // a cut-off last field even when that prefix is otherwise valid CSV.
      if (
        !text.endsWith("\n") ||
        Buffer.byteLength(text) > IPULLUPULL_MAX_CATALOG_BYTES
      )
        throw new Error(
          "CSV is unterminated or exceeds the 4 MiB checkpoint bound; inspect the export before retrying.",
        );
      const records: unknown = parse(text, {
        bom: true,
        max_record_size: 64 * 1024,
        columns: (headers: string[]) => {
          for (const key of Object.keys(IPullUPullRecordSchema.fields)) {
            if (headers.filter((header) => header === key).length !== 1)
              throw new Error(
                `CSV requires exactly one ${key} column; inspect the export schema.`,
              );
          }
          // Extra part-description columns can legitimately repeat. Only the
          // consumed vehicle fields above must have unique headings.
          return headers;
        },
      });
      return Schema.decodeUnknownSync(
        Schema.Array(IPullUPullRecordSchema).pipe(
          Schema.minItems(1),
          Schema.maxItems(IPULLUPULL_MAX_CATALOG_RECORDS),
        ),
      )(records);
    },
    catch: (cause) => new IPullUPullProviderError({ cause }),
  });
}

/** One unfiltered export, measured at 733 KB / 4,275 rows on 2026-09-15. */
export function fetchIPullUPullCatalog(requestGate?: ProviderRequestGate) {
  return fetchProviderBody({
    url: IPULLUPULL_EXPORT_URL,
    receipt: "native-utf8",
    context: "iPull-uPull CSV export",
    headers: { Accept: "text/csv" },
    requestGate,
    retry: IPULLUPULL_REQUEST_RETRY,
    read: async (response, signal) => {
      try {
        if (
          response.status !== 200 ||
          response.headers.has("content-range") ||
          response.headers.has("link")
        )
          throw new Error(
            `CSV returned HTTP ${response.status} or partial/paginated headers; no catalog was accepted.`,
          );
        if (
          !response.headers
            .get("content-type")
            ?.toLowerCase()
            .startsWith("text/csv")
        )
          throw new Error(
            "Expected text/csv; inspect the endpoint for an error page or format change.",
          );
        return await readIPullUPullResponseText(
          response,
          "CSV",
          signal,
          undefined,
          undefined,
          verifiedProviderUtf8(response),
        );
      } catch (cause) {
        throw new IPullUPullProviderError({ cause });
      }
    },
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof IPullUPullProviderError ||
      ProviderChunkClock.isDeferral(cause)
        ? cause
        : new IPullUPullProviderError({ cause }),
    ),
    Effect.flatMap(parseIPullUPullCsv),
  );
}
