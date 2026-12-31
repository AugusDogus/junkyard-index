import { Effect } from "effect";
import {
  readBoundedResponseText,
  type ResponseTextDecoding,
} from "./ipullupull-response-text";
import {
  HEAVYTRUCKPARTS_REQUEST_GAP_MS,
  heavyTruckPartsHostSlot,
} from "./heavytruckparts-host-slot";
import {
  HeavyTruckPartsChallengeError,
  isHeavyTruckPartsChallengeHtml,
} from "./heavytruckparts-html";
import { BodyCheck } from "./provider-body";
import { ProviderFailure } from "./provider-failure";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";

// HTP pages declare UTF-8 but carry stray windows-1252 bytes, such as 0xD7 in
// Crest's "4x4" description. Completeness rests on the census guards, not on
// rejecting a malformed character. Dutcher and C&S stay strict.
export const HTP_TEXT_DECODING: ResponseTextDecoding = "utf-8-replace";
// All three sources share this local gate and the deployed Redis host lease.
const serial = Effect.runSync(Effect.makeSemaphore(1));
export const heavyTruckPartsRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(request);
const RESPONSE_DIAGNOSTIC_HEADERS = [
  "location",
  "server",
  "via",
  "cf-ray",
  "cf-mitigated",
  "x-sucuri-id",
  "x-sucuri-block",
  "x-varnish",
  "content-type",
] as const;
const RESPONSE_DIAGNOSTIC_HEADER_MAX_CHARS = 200;

function responseDiagnosticParts(response: Response): string[] {
  const parts: string[] = [];
  for (const name of RESPONSE_DIAGNOSTIC_HEADERS) {
    const value = response.headers
      .get(name)
      ?.replace(/\s+/g, " ")
      .trim()
      .slice(0, RESPONSE_DIAGNOSTIC_HEADER_MAX_CHARS);
    if (value) parts.push(`${name}=${value}`);
  }
  return parts;
}

function responseDiagnostics(response: Response): string {
  const parts = responseDiagnosticParts(response);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}
export function fetchHeavyTruckPartsPage(
  url: string,
  gate: ProviderRequestGate,
  label: string,
  decoding: ResponseTextDecoding,
  yard?: string,
) {
  return heavyTruckPartsRequestGate(
    gate(
      Effect.gen(function* () {
        return yield* fetchProviderBody({
          url,
          yard,
          receipt: true,
          context: label + " " + url,
          redirect: "manual",
          // Every status is inspected here so the body is cancelled before stopping.
          retry: {
            timeoutMs: 25_000,
            retryLimit: 0,
            retryNetworkErrors: false,
            retryableStatusCodes: [],
          },
          read: async (response, signal) => {
            if (
              response.status !== 200 ||
              response.redirected ||
              response.headers.has("content-range") ||
              (response.url && response.url !== url) ||
              response.headers
                .get("content-type")
                ?.split(";")[0]
                ?.trim()
                .toLowerCase() !== "text/html"
            ) {
              const diagnostics = responseDiagnostics(response);
              await response.body?.cancel();
              throw new Error(
                `Expected complete unredirected HTML HTTP 200, received ${response.status}${diagnostics}`,
              );
            }
            const context = label + " " + url;
            // Read with bounded text decoding first so a <= 16 KiB Client Challenge
            // interstitial is classified as a blocked response with cf-ray and HTML
            // diagnostics before document grammar or store/owner parsers run.
            const raw = await readBoundedResponseText(
              response,
              context,
              signal,
              2 * 1024 * 1024,
              decoding,
              BodyCheck.enforce("text"),
            );
            if (isHeavyTruckPartsChallengeHtml(raw)) {
              throw new HeavyTruckPartsChallengeError(
                raw,
                responseDiagnosticParts(response),
              );
            }
            // A body cut off under gzip, where Content-Length cannot be compared,
            // fails the document check as a retried request instead of reaching
            // the parser's same-day rejection.
            const verified = BodyCheck.verify(
              BodyCheck.enforce("document"),
              raw,
              context,
              response.url || null,
            );
            if (verified instanceof ProviderFailure) throw verified;
            return verified;
          },
        });
      }).pipe(
        // Keep the deployed host lease through the body and completed gap.
        Effect.ensuring(Effect.sleep(HEAVYTRUCKPARTS_REQUEST_GAP_MS)),
        Effect.mapError((cause) =>
          cause instanceof Error ? cause : new Error(String(cause)),
        ),
        heavyTruckPartsHostSlot,
      ),
    ),
  );
}
