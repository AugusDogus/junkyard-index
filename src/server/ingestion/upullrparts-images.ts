import {
  isTransientOriginStatus,
  singleTransientResend,
} from "./transient-status";
import { Effect, Schedule, Schema } from "effect";
import { ProviderRequestError } from "./errors";
import { ProviderFailure } from "./provider-failure";
import { fetchProviderJson } from "./provider-http-client";
import { hasHttpPaginationLink } from "./provider-http-pagination";
import {
  UPULLRPARTS_API_URL,
  UpullRPartsProviderError,
} from "./upullrparts-client";

// The public inventory UI loads visible stock thumbnails concurrently. Keep
// this independent of the serial catalog/make gate and inside its checkpoint.
export const UPULLRPARTS_IMAGE_CONCURRENCY = 8;
const photoOrder = [6, 3, 4, 1, 5, 2];

function photoRank(fileName: string): number {
  const index = /_(\d+)_/.exec(fileName)?.[1];
  const rank = photoOrder.indexOf(Number(index));
  return rank < 0 ? photoOrder.length : rank;
}

export function fetchUpullRPartsImage(
  stock: string,
  yard?: string,
  proxy?: string,
) {
  const image = Schema.Struct({
    fileName: Schema.String,
    url: Schema.String,
  }).pipe(
    Schema.filter(
      ({ fileName, url }) =>
        fileName.startsWith(`${stock}_`) &&
        /^[\w.-]+\.jpg$/i.test(fileName) &&
        url === `https://api.aaaparts.com/staticImages/${fileName}`,
    ),
  );
  const mayResend = singleTransientResend();
  return fetchProviderJson({
    url: UPULLRPARTS_API_URL,
    yard,
    proxy,
    context: `U Pull R Parts getVehicleImages stock ${stock}`,
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "JunkyardIndex/1.0",
    },
    body: new URLSearchParams({
      action: "doAaaApiCall",
      apiAction: "getVehicleImages",
      stockID: stock,
    }).toString(),
    schema: Schema.Struct({
      success: Schema.Literal(1),
      images: Schema.Array(image).pipe(Schema.maxItems(100)),
    }),
    onResponse: (response) => {
      if (
        response.status === 206 ||
        response.headers.has("content-range") ||
        hasHttpPaginationLink(response.headers)
      ) {
        throw new Error(
          `U Pull R Parts getVehicleImages stock ${stock} returned a partial or paginated response. Verify the photo endpoint before retrying from cursor 0; no yard or vehicle batches were emitted.`,
        );
      }
    },
    // Use one photo-layer retry budget, rather than nesting transport retries
    // around the helper's HTTP/timeout retries and multiplying attempts.
    retry: {
      retryLimit: 0,
      retryNetworkErrors: false,
      jitter: false,
      deferStatuses: [],
      deferTimeouts: false,
    },
  }).pipe(
    Effect.retry(
      Schedule.intersect(
        Schedule.recurs(2),
        Schedule.exponential("1 second"),
      ).pipe(
        Schedule.whileInput<Error>(
          (error) =>
            (error instanceof ProviderFailure &&
              ((error.refusal !== null &&
                (error.refusal.status === 429 ||
                  // An HTTP 500 fails the lookup.
                  (error.refusal.status !== 500 &&
                    isTransientOriginStatus(error.refusal.status))) &&
                mayResend(error.refusal.status)) ||
                error.kind === "timeout")) ||
            // Node/Bun fetch rejects with TypeError for transport failures. The
            // shared helper also wraps onResponse errors, which must not retry.
            (error instanceof ProviderRequestError &&
              error.cause instanceof TypeError),
        ),
      ),
    ),
    Effect.map(
      ({ images }) =>
        [...images].sort(
          (a, b) => photoRank(a.fileName) - photoRank(b.fileName),
        )[0]?.url ?? null,
    ),
    Effect.mapError((cause) => new UpullRPartsProviderError({ cause })),
  );
}

/** One lookup per distinct stock, including explicit empty photo lists. */
export function loadUpullRPartsImages(
  vehicles: readonly (
    | string
    | null
    | { stockNumber: string | null; locationCode: string }
  )[],
  proxy?: string,
) {
  const yards = new Map<string, string | undefined>();
  for (const vehicle of vehicles) {
    const stockNumber =
      typeof vehicle === "string" ? vehicle : (vehicle?.stockNumber ?? null);
    const locationCode =
      typeof vehicle === "object" ? vehicle?.locationCode : undefined;
    if (stockNumber === null) continue;
    if (!yards.has(stockNumber)) yards.set(stockNumber, locationCode);
    else if (yards.get(stockNumber) !== locationCode)
      yards.set(stockNumber, undefined);
  }
  return Effect.forEach(
    yards,
    ([stock, yard]) =>
      fetchUpullRPartsImage(stock, yard, proxy).pipe(
        Effect.map((url) => [stock, url] as const),
      ),
    { concurrency: UPULLRPARTS_IMAGE_CONCURRENCY },
  ).pipe(Effect.map((entries) => new Map(entries)));
}
