import { Data, Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";
import { pullsavewaPhotoKey } from "./pullsavewa-cursor";
import type { PullsavewaYard } from "./pullsavewa-yard-metadata";
import { ProviderChunkClock } from "./provider-chunk-clock";

const PULLSAVEWA_PHOTO_TIMEOUT_MS = 10_000;
const PULLSAVEWA_ACCEPTED_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export type PullsavewaPhotoCheckResult =
  | { readonly kind: "ok" }
  | { readonly kind: "missing"; readonly reason: string }
  | { readonly kind: "blocked"; readonly status: number }
  | { readonly kind: "transient"; readonly detail: string };

export class PullsavewaProviderError extends Data.TaggedError(
  "PullsavewaProviderError",
)<{ operation: string; cause: unknown }> {
  override get message() {
    return `Pull & Save ${this.operation}: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}. Reconciliation is blocked and previous inventory is preserved. Inspect the native yard catalog before retrying the last validated checkpoint.`;
  }
}

async function probePullsavewaPhoto(
  url: string,
  signal: AbortSignal,
): Promise<PullsavewaPhotoCheckResult> {
  if (pullsavewaPhotoKey(url) === null) {
    return { kind: "missing", reason: "unverified-photo-url" };
  }
  let response = await fetch(url, {
    method: "HEAD",
    redirect: "manual",
    signal,
    headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "image/*" },
  });
  if (response.status === 405) {
    await response.body?.cancel().catch(() => {});
    response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "image/*" },
    });
  }
  const status = response.status;
  const mime =
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ??
    "";
  await response.body?.cancel().catch(() => {});
  if (status === 403 || status === 429) {
    return { kind: "blocked", status };
  }
  if (
    status === 404 ||
    status === 410 ||
    [301, 302, 303, 307, 308].includes(status)
  ) {
    return { kind: "missing", reason: `http-${status}` };
  }
  if (status === 200) {
    return PULLSAVEWA_ACCEPTED_IMAGE_MIMES.has(mime)
      ? { kind: "ok" }
      : {
          kind: "missing",
          reason: `unexpected-content-type:${mime || "missing"}`,
        };
  }
  return { kind: "transient", detail: `HTTP ${status}` };
}

/** Verify a pinned Pull & Save WA photo URL with HEAD (falling back to GET on 405). */
export function checkPullsavewaPhoto(
  url: string,
  gate?: ProviderRequestGate,
): Effect.Effect<PullsavewaPhotoCheckResult> {
  const run = Effect.tryPromise({
    try: (interrupted) =>
      probePullsavewaPhoto(
        url,
        AbortSignal.any([
          interrupted,
          AbortSignal.timeout(PULLSAVEWA_PHOTO_TIMEOUT_MS),
        ]),
      ),
    catch: (cause): PullsavewaPhotoCheckResult => ({
      kind: "transient",
      detail: cause instanceof Error ? cause.message : String(cause),
    }),
  }).pipe(Effect.catchAll((result) => Effect.succeed(result)));
  return gate ? gate(run) : run;
}

export function fetchPullsavewaPage(
  yard: PullsavewaYard,
  url: string,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const terminal =
      url.startsWith(yard.inventoryUrl + "?start=") &&
      /^[1-9]\d*$/.test(url.slice((yard.inventoryUrl + "?start=").length));
    if (
      url !== yard.websiteUrl &&
      url !== yard.inventoryUrl &&
      url !== yard.inventoryUrl + "?recperpage=ALL" &&
      !terminal
    )
      return yield* Effect.fail(
        new Error("URL is outside the pinned native yard controls"),
      );
    return yield* fetchProviderBody({
      url,
      yard: yard.code,
      context: "Pull & Save " + yard.code,
      requestGate: gate,
      headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "text/html" },
      retry: {
        timeoutMs: 20_000,
        retryLimit: 0,
        retryNetworkErrors: false,
        jitter: false,
      },
      onResponse: (r) => {
        if (r.status !== 200 || r.headers.has("content-range"))
          throw new Error(
            "Expected complete HTTP 200, received HTTP " + r.status,
          );
        if (r.url && r.url !== url)
          throw new Error(
            "Native yard endpoint redirected away from its verified destination",
          );
      },
      read: async (response, signal) => {
        if (
          response.headers
            .get("content-type")
            ?.split(";")[0]
            ?.trim()
            .toLowerCase() !== "text/html"
        )
          throw new Error("Expected native HTML content type");
        return readIPullUPullResponseText(
          response,
          "Pull & Save " + yard.code,
          signal,
        );
      },
    });
  }).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) =>
        new PullsavewaProviderError({
          operation: yard.code + " request",
          cause,
        }),
    ),
  );
}
