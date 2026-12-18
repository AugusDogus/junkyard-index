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
  IPULLUPULLCA_EXPORT_URL,
  IPULLUPULLCA_MAX_CATALOG_RECORDS,
} from "./ipullupullca-yard-metadata";

export const IPULLUPULLCA_MAX_CATALOG_BYTES = IPULLUPULL_MAX_RESPONSE_BYTES;

export const IPULLUPULLCA_REQUEST_RETRY = {
  retryLimit: 2,
  retryNetworkErrors: false,
  jitter: false,
  retryableStatusCodes: [502, 503, 504],
  deferStatuses: [429],
  deferTimeouts: false,
  cooldown: { delayMs: 60 * 60_000, doubling: false, limitMs: 60 * 60_000 },
} as const satisfies Partial<ProviderRetryPolicy>;

export class IPullUPullCaProviderError extends Data.TaggedError(
  "IPullUPullCaProviderError",
)<{
  cause: unknown;
}> {
  override get message() {
    return `iPull-uPull Canada catalog: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`;
  }
}

export const IPullUPullCaRecordSchema = Schema.Struct({
  "Date Added": Schema.String,
  Year: Schema.String,
  Make: Schema.String,
  Model: Schema.String,
  VIN: Schema.String,
  "Stock#": Schema.String,
  Yard: Schema.String,
  Row: Schema.String,
  "Fresh Set": Schema.String,
});

export type IPullUPullCaRecord = Schema.Schema.Type<
  typeof IPullUPullCaRecordSchema
>;

export function parseIPullUPullCaCsv(text: string) {
  return Effect.try({
    try: () => {
      if (
        !text.endsWith("\n") ||
        Buffer.byteLength(text) > IPULLUPULLCA_MAX_CATALOG_BYTES
      )
        throw new Error(
          "CSV is unterminated or exceeds the 4 MiB checkpoint bound; inspect the export before retrying.",
        );
      const records: unknown = parse(text, {
        bom: true,
        max_record_size: 64 * 1024,
        columns: (headers: string[]) => {
          const trimmed = headers.map((header) => header.trim());
          for (const key of Object.keys(IPullUPullCaRecordSchema.fields)) {
            if (trimmed.filter((header) => header === key).length !== 1)
              throw new Error(
                `CSV requires exactly one ${key} column; inspect the export schema.`,
              );
          }
          return trimmed;
        },
      });
      return Schema.decodeUnknownSync(
        Schema.Array(IPullUPullCaRecordSchema).pipe(
          Schema.minItems(1),
          Schema.maxItems(IPULLUPULLCA_MAX_CATALOG_RECORDS),
        ),
      )(records);
    },
    catch: (cause) => new IPullUPullCaProviderError({ cause }),
  });
}

/** Single unfiltered CSV export, measured at 88 KB / 1,177 rows on 2026-12-18. */
export function fetchIPullUPullCaCatalog(requestGate?: ProviderRequestGate) {
  return fetchProviderBody({
    url: IPULLUPULLCA_EXPORT_URL,
    receipt: "native-utf8",
    context: "iPull-uPull Canada CSV export",
    headers: { Accept: "text/csv" },
    requestGate,
    retry: IPULLUPULLCA_REQUEST_RETRY,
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
        throw new IPullUPullCaProviderError({ cause });
      }
    },
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof IPullUPullCaProviderError ||
      ProviderChunkClock.isDeferral(cause)
        ? cause
        : new IPullUPullCaProviderError({ cause }),
    ),
    Effect.flatMap(parseIPullUPullCaCsv),
  );
}
