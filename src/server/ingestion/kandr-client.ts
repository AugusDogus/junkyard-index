import { Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import type { ProviderRequestGate } from "./provider-http-client";
import {
  KANDR_CONTROLS,
  KANDR_MAX_BODY_BYTES,
  KandrNative,
} from "./kandr-native";
import { KandrError, kandrBoundary } from "./kandr-contract";

export const KANDR_REQUEST_TIMEOUT_MS = 20_000;
const KANDR_IMAGE_ORIGIN = "https://imagehost.heavytruckparts.net";
const KANDR_PHOTO_TIMEOUT_MS = 10_000;
const KANDR_PHOTO_MAX_HOPS = 3;
const KANDR_PLACEHOLDER_PATH =
  /(?:noimagesmall|placeholder|no[-_ ]?(?:image|photo)|coming[-_ ]?soon)/i;
const KANDR_ACCEPTED_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export type KandrPhotoCheckResult =
  | { readonly kind: "ok" }
  | { readonly kind: "missing"; readonly reason: string }
  | { readonly kind: "blocked"; readonly status: number }
  | { readonly kind: "transient"; readonly detail: string };

const serial = Effect.runSync(Effect.makeSemaphore(1));
export const kandrRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep("2500 millis"))),
  );

async function probePhoto(
  url: string,
  signal: AbortSignal,
): Promise<KandrPhotoCheckResult> {
  const initial = URL.parse(url);
  if (
    !initial ||
    initial.origin !== KANDR_IMAGE_ORIGIN ||
    initial.username ||
    initial.password ||
    initial.search ||
    initial.hash ||
    KANDR_PLACEHOLDER_PATH.test(initial.pathname)
  ) {
    return { kind: "missing", reason: "unverified-photo-url" };
  }
  let current = initial;
  for (let hop = 0; hop < KANDR_PHOTO_MAX_HOPS; hop++) {
    let response = await fetch(current.href, {
      method: "HEAD",
      redirect: "manual",
      signal,
      headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "image/*" },
    });
    if (response.status === 405) {
      await response.body?.cancel().catch(() => {});
      response = await fetch(current.href, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "image/*" },
      });
    }
    const status = response.status;
    const location = response.headers.get("location");
    const mime =
      response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() ?? "";
    await response.body?.cancel().catch(() => {});
    if (status === 403 || status === 429) {
      return { kind: "blocked", status };
    }
    if (status === 404 || status === 410) {
      return { kind: "missing", reason: `http-${status}` };
    }
    if ([301, 302, 303, 307, 308].includes(status)) {
      const next = location ? URL.parse(location, current) : null;
      if (!next) return { kind: "missing", reason: "empty-redirect" };
      if (KANDR_PLACEHOLDER_PATH.test(next.pathname)) {
        return { kind: "missing", reason: "placeholder-redirect" };
      }
      if (next.origin !== KANDR_IMAGE_ORIGIN) {
        return { kind: "missing", reason: "foreign-redirect" };
      }
      current = next;
      continue;
    }
    if (status === 200) {
      return KANDR_ACCEPTED_IMAGE_MIMES.has(mime)
        ? { kind: "ok" }
        : {
            kind: "missing",
            reason: `unexpected-content-type:${mime || "missing"}`,
          };
    }
    return { kind: "transient", detail: `HTTP ${status}` };
  }
  return { kind: "missing", reason: "too-many-redirects" };
}

/** Verify a published K&R photo URL without following placeholder redirects. */
export function checkKandrPhoto(
  url: string,
  gate?: ProviderRequestGate,
): Effect.Effect<KandrPhotoCheckResult> {
  const run = Effect.tryPromise({
    try: (interrupted) =>
      probePhoto(
        url,
        AbortSignal.any([
          interrupted,
          AbortSignal.timeout(KANDR_PHOTO_TIMEOUT_MS),
        ]),
      ),
    catch: (cause): KandrPhotoCheckResult => ({
      kind: "transient",
      detail: cause instanceof Error ? cause.message : String(cause),
    }),
  }).pipe(Effect.catchAll((result) => Effect.succeed(result)));
  return gate ? gate(run) : run;
}

async function document(url: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(url, {
    method: "GET",
    redirect: "manual",
    signal,
    headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "text/html" },
  });
  if (
    response.status !== 200 ||
    response.redirected ||
    (response.url && response.url !== url) ||
    response.headers.has("content-range") ||
    response.headers.has("cf-mitigated") ||
    response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== "text/html"
  ) {
    const failure = new Error(
      `Expected complete owned HTTP 200 text/html at ${url}; received HTTP ${response.status}`,
    );
    try {
      await response.body?.cancel();
    } catch (cleanup) {
      throw new AggregateError(
        [failure, cleanup],
        failure.message + "; unread response cancellation also failed",
      );
    }
    throw failure;
  }
  return readIPullUPullResponseText(
    response,
    "K&R " + url,
    signal,
    KANDR_MAX_BODY_BYTES,
  );
}

/** One bounded request/body lifetime. No automatic retry or redirect follow. */
export function readKandrPage(
  url: string,
  gate: ProviderRequestGate = kandrRequestGate,
) {
  return gate(
    Effect.suspend(() => {
      const owned = kandrBoundary("request destination", () => {
        if (url === KANDR_CONTROLS) return;
        const parsed = URL.parse(url);
        const destination = KandrNative.destination(
          url,
          parsed?.searchParams.has("more") ?? false,
        );
        if (destination.url !== url)
          throw new Error("Use the exact published native destination");
      });
      if (!owned.ok) return Effect.fail(owned.error);
      const lifetime = new AbortController(),
        deadline = AbortSignal.timeout(KANDR_REQUEST_TIMEOUT_MS);
      let pending: Promise<string> | null = null;
      return Effect.tryPromise({
        try: (interrupted) => {
          pending = document(
            url,
            AbortSignal.any([lifetime.signal, interrupted, deadline]),
          );
          return pending;
        },
        catch: (cause) =>
          KandrError.create(
            "request/body " + url,
            cause instanceof Error ? cause.message : String(cause),
          ),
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
          duration: "20 seconds",
          onTimeout: () =>
            KandrError.create(
              "request/body " + url,
              "Combined request and body deadline exceeded 20 seconds",
            ),
        }),
      );
    }),
  );
}
