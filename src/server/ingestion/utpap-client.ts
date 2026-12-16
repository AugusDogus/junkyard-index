import { fetchCrawlDocument } from "./crawl-traffic";
import { ingestionValidation } from "./ingestion-validation";
import { Data, Effect } from "effect";
import { DonorPhoto, DonorPhotoOversized } from "./donor-photo";
import type { DonorPhotoStore } from "./donor-photo-store";
import { inventoryVin } from "./inventory-vin";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import {
  parseUtpapMakes,
  parseUtpapMakePage,
  parseUtpapXml,
} from "./utpap-parser";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";
import {
  UTPAP_ORIGIN,
  parseUtpapYard,
  utpapMakePath,
  utpapYardSlug,
  type UtpapYardCode,
} from "./utpap-yard-metadata";
import { ProviderChunkClock } from "./provider-chunk-clock";
import { SourceValidationPolicy } from "./source-validation";

export class UtpapProviderError extends Data.TaggedError("UtpapProviderError")<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    return (
      "Utah Pic-A-Part " +
      this.operation +
      ": " +
      (this.cause instanceof Error ? this.cause.message : String(this.cause)) +
      ". No advanced checkpoint accepted; retain previous inventory and inspect the native source before retrying."
    );
  }
}
function text(
  yard: UtpapYardCode,
  path: string,
  kind: "html" | "xml",
  gate: ProviderRequestGate,
) {
  const url = UTPAP_ORIGIN + path;
  return Effect.gen(function* () {
    return yield* fetchProviderBody({
      url,
      yard,
      context: "Utah Pic-A-Part " + path,
      requestGate: gate,
      retry: { timeoutMs: 20_000, retryLimit: 0, retryNetworkErrors: false },
      onResponse: (r) => {
        if (
          r.status !== 200 ||
          r.headers.has("content-range") ||
          (r.url && r.url !== url)
        )
          throw new Error(
            "Expected complete HTTP 200 from the verified Utah endpoint, received " +
              r.status,
          );
      },
      read: async (response, signal) => {
        const mime = response.headers
          .get("content-type")
          ?.split(";")[0]
          ?.trim()
          .toLowerCase();
        if (mime !== (kind === "html" ? "text/html" : "text/xml"))
          throw new Error("Unexpected Utah content type " + mime);
        return readIPullUPullResponseText(response, "Utah " + path, signal);
      },
    });
  }).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) => new UtpapProviderError({ operation: path, cause }),
    ),
  );
}
export function fetchUtpapStart(
  code: UtpapYardCode,
  gate: ProviderRequestGate,
) {
  const slug = utpapYardSlug(code);
  const premiumName = code === "1064" ? "Ogden" : "Orem";
  return Effect.gen(function* () {
    const inventory = yield* text(
      code,
      "/" + slug + "-inventory/",
      "html",
      gate,
    );
    const premium = yield* text(
      code,
      "/" + slug + "-premium-inventory/",
      "html",
      gate,
    );
    const premiumPath = "/invupdPremium" + premiumName + ".html";
    const script = yield* text(code, premiumPath, "html", gate);
    const xmlPath = "/" + code + "_inventory.xml";
    const xml = yield* text(code, xmlPath, "xml", gate);
    const directory = yield* text(code, utpapMakePath(code), "html", gate);
    return yield* ingestionValidation({
      try: () => {
        const yard = parseUtpapYard(inventory, code);
        if (
          !inventory.includes(UTPAP_ORIGIN + utpapMakePath(code)) ||
          !premium.includes(UTPAP_ORIGIN + premiumPath) ||
          !script.includes("fetch('" + xmlPath.slice(1) + "')")
        )
          throw new Error(
            "Utah official inventory no longer publishes the verified PHP/XML paths",
          );
        const parsed = parseUtpapXml(xml, code);
        // Blank-make donors have no native make search, so they cannot join;
        // the site lists them as one blank make option.
        const records = parsed.filter((r) => r.MAKE.trim() !== "");
        const excluded = parsed.filter((r) => r.MAKE.trim() === "");
        if (
          excluded.length / parsed.length >
          SourceValidationPolicy.maximumRejectionRatio
        )
          throw new Error(
            excluded.length +
              " of " +
              parsed.length +
              " XML donors have a blank make, above the 10% limit; inspect the XML MAKE field before accepting this yard",
          );
        const excludedStocks = excluded.map((r) => r.STOCKNUMBER);
        // Still on the lot, so their valid VINs keep published rows present.
        const excludedVins = excluded.flatMap((r) => {
          const vin = inventoryVin(r.VIN, r.iYEAR);
          return vin ? [vin] : [];
        });
        const options = parseUtpapMakes(directory);
        const makes = (
          excludedStocks.length ? options.filter((m) => m !== "") : options
        ).sort();
        if (
          JSON.stringify(makes) !==
          JSON.stringify([...new Set(records.map((r) => r.MAKE))].sort())
        )
          throw new Error("Utah XML and native make directory disagree");
        return { yard, records, makes, excludedStocks, excludedVins };
      },
      catch: (cause) =>
        new UtpapProviderError({
          operation: "yard " + code + " complete feed discovery",
          cause,
        }),
    });
  });
}
export function fetchUtpapMake(
  code: UtpapYardCode,
  make: string,
  gate: ProviderRequestGate,
) {
  return text(code, utpapMakePath(code, make), "html", gate).pipe(
    Effect.flatMap((raw) =>
      ingestionValidation({
        try: () => parseUtpapMakePage(raw, code, make),
        catch: (cause) =>
          new UtpapProviderError({
            operation: "yard " + code + " make " + make,
            cause,
          }),
      }),
    ),
  );
}

function isTransientPhotoTransportError(cause: unknown): boolean {
  const text = cause instanceof Error ? `${cause.name} ${cause.message}` : String(cause);
  return /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|UND_ERR|TimeoutError|operation timed out|socket connection was closed|fetch failed/i.test(
    text,
  );
}

export function preserveUtpapPhoto(
  yard: UtpapYardCode,
  raw: string,
  store: DonorPhotoStore,
  gate: ProviderRequestGate,
  options?: { readonly maxAttempts?: number; readonly retryDelayMs?: number },
) {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
  const retryDelayMs = options?.retryDelayMs ?? 500;
  return gate(
    Effect.tryPromise({
      try: async (signal) => {
        const url = URL.parse(raw);
        if (
          !url ||
          url.origin !== UTPAP_ORIGIN ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          !/^\/(?:Ogden|Orem)-inventory-photos\/[AK]\d{6}\.jpeg$/.test(
            url.pathname,
          )
        )
          throw new Error(
            "Utah photo is not a published stock-specific donor image",
          );
        let photo: DonorPhoto | null = null;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          try {
            const response = await fetchCrawlDocument(
              url.href,
              {
                redirect: "manual",
                signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
                headers: {
                  "User-Agent": "JunkyardIndex/1.0",
                  Accept: "image/jpeg",
                },
              },
              yard,
            );
            if (response.status !== 200) {
              await response.body?.cancel();
              throw new Error(
                "Provided Utah donor photo requires HTTP 200; received HTTP " +
                  response.status,
              );
            }
            try {
              photo = await DonorPhoto.read(response);
              break;
            } catch (cause) {
              // A well-formed oversized image is a native fact, not a transport
              // failure: list the donor without it instead of stalling the source.
              if (cause instanceof DonorPhotoOversized)
                return { status: "oversized" as const, detail: cause.message };
              throw cause;
            }
          } catch (cause) {
            if (
              attempt >= maxAttempts ||
              signal.aborted ||
              !isTransientPhotoTransportError(cause)
            )
              throw cause;
            await new Promise((resolve) =>
              setTimeout(resolve, retryDelayMs * attempt),
            );
          }
        }
        if (!photo) throw new Error("Utah photo download produced no bytes");
        const hash = await store.save(photo.bytes);
        if (hash !== photo.hash)
          throw new Error("Utah preserved photo differs from the source bytes");
        return { status: "preserved" as const, hash };
      },
      catch: (cause) =>
        new UtpapProviderError({ operation: "preserve donor photo", cause }),
    }),
  );
}
