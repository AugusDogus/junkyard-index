import { isTransientOriginStatus, singleTransientResend } from "./transient-status";
import {
  catalogDonor,
  observeFetch,
  photoRead,
  photoStoreOperation,
  recordCached,
  recordNative,
} from "./chesterfield-observed";
import { fetchCrawlDocument } from "./crawl-traffic";
import type { ChesterfieldYardName } from "./chesterfield-donor";
import { Data, Effect } from "effect";
import { z } from "zod";
import { DonorPhoto, DonorPhotoOversized } from "./donor-photo";
import type { DonorPhotoStore } from "./donor-photo-store";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";
import {
  parseRetryAfterMs,
  type ProviderRequestGate,
} from "./provider-http-client";

const payload = z.object({
  _rails: z.object({
    message: z.string().min(1).max(1024),
    pur: z.enum(["blob_id", "variation"]),
    exp: z.string().nullable().optional(),
  }),
});

/** Chesterfield caches YardSmart signed URLs on a 12-hour boundary (01:00/13:00 UTC)
 * and can serve expired URLs for ~15-30m after the boundary before refreshing. */
export const CHESTERFIELD_EXPIRED_PHOTO_COOLDOWN_MS = 15 * 60_000;
export const CHESTERFIELD_EXPIRY_GRACE_MS = 5 * 60_000;

/** A single donor's non-expired photo is missing (404/410) or oversized on the
 * storage host. Retrying cannot recreate it, so callers may emit the donor
 * without its photo instead of aborting the whole Chesterfield catalog. */
export class ChesterfieldPhotoUnavailable extends Data.TaggedError(
  "ChesterfieldPhotoUnavailable",
)<{ status: number; detail: string }> {
  override get message() {
    return `Chesterfield donor photo unavailable (${this.detail})`;
  }
}

function parseChesterfieldSignedSegments(raw: string) {
  const url = URL.parse(raw);
  if (
    !url ||
    url.origin !== "https://api.yardsmartapp.com" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return null;
  const match =
    /^\/rails\/active_storage\/representations\/redirect\/([^/]+)\/([^/]+)\/[^/]+$/.exec(
      url.pathname,
    );
  if (!match?.[1] || !match[2]) return null;
  try {
    const values = [match[1], match[2]].map((signed) => {
      if (!/^[A-Za-z0-9_+=-]+--[a-f0-9]{40,128}$/.test(signed)) return null;
      return payload.parse(
        JSON.parse(
          Buffer.from(signed.split("--")[0] ?? "", "base64url").toString(
            "utf8",
          ),
        ),
      )._rails;
    });
    if (values[0]?.pur !== "blob_id" || values[1]?.pur !== "variation")
      return null;
    return { blob: values[0], variation: values[1] };
  } catch {
    return null;
  }
}

/** Inspect a native signed reference without changing its signature or expiry. */
export function chesterfieldPhotoIdentity(raw: string): string | null {
  return parseChesterfieldSignedSegments(raw)?.blob.message ?? null;
}

/** Return the signed blob expiry timestamp in epoch ms, or null if absent. */
export function chesterfieldPhotoExpiry(raw: string): number | null {
  const exp = parseChesterfieldSignedSegments(raw)?.blob.exp;
  if (!exp) return null;
  const parsed = Date.parse(exp);
  return Number.isFinite(parsed) ? parsed : null;
}

function isTransientPhotoTransportError(cause: unknown): boolean {
  const text =
    cause instanceof Error ? `${cause.name} ${cause.message}` : String(cause);
  return /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|UND_ERR|TimeoutError|operation timed out|socket connection was closed|fetch failed/i.test(
    text,
  );
}

function allowedHop(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    !url.hash &&
    (url.hostname === "api.yardsmartapp.com" ||
      url.hostname === "cap-uploads-production.s3.amazonaws.com")
  );
}

/** Fetch only published URLs through verified hosts. Never synthesize a renewal. */
export function preserveChesterfieldPhoto(
  raw: string,
  store: DonorPhotoStore,
  gate: ProviderRequestGate,
  yard?: ChesterfieldYardName,
  stock?: string,
  options?: {
    readonly maxAttempts?: number;
    readonly retryDelayMs?: number;
    readonly now?: () => number;
  },
) {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
  const retryDelayMs = options?.retryDelayMs ?? 500;
  const now = options?.now ?? Date.now;
  return Effect.gen(function* () {
    if (!chesterfieldPhotoIdentity(raw))
      return yield* Effect.fail(
        new Error(
          "Chesterfield donor photo has no verified native blob identity",
        ),
      );
    const expiryMs = chesterfieldPhotoExpiry(raw);
    const donor = catalogDonor(yard, stock, raw);
    let predecessor: string | null = null;
    const cached = yield* Effect.tryPromise({
      try: () => photoStoreOperation(() => store.findByUrl(raw)),
      catch: (cause) =>
        cause instanceof Error ? cause : new Error(String(cause)),
    });
    if (cached !== null) {
      recordCached(donor, cached);
      return cached;
    }
    let current = new URL(raw);
    for (let hop = 0; hop < 4; hop++) {
      if (!allowedHop(current))
        return yield* Effect.fail(
          new Error(
            "Chesterfield photo redirect left its verified storage hosts",
          ),
        );
      const result = yield* gate(
        Effect.tryPromise({
          try: async (signal) => {
            const read = photoRead(current.href, donor, hop, predecessor);
            const mayResend = singleTransientResend();
            for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
              try {
                const response = await observeFetch(read, () =>
                  fetchCrawlDocument(
                    current.href,
                    {
                      redirect: "manual",
                      headers: {
                        "User-Agent": "JunkyardIndex/1.0",
                        Accept: "image/jpeg, image/png",
                      },
                      signal: AbortSignal.any([
                        signal,
                        AbortSignal.timeout(20_000),
                      ]),
                    },
                    yard,
                  ),
                );
                if ([301, 302, 303, 307, 308].includes(response.status)) {
                  const location = response.headers.get("location");
                  await response.body?.cancel();
                  const next = location ? URL.parse(location, current) : null;
                  if (!next || !allowedHop(next))
                    throw new Error(
                      "Chesterfield photo redirect has an unverified destination",
                    );
                  if (location)
                    predecessor = recordNative(read, {
                      kind: "redirect",
                      location,
                    });
                  return { kind: "redirect" as const, next };
                }
                if (response.status === 404 || response.status === 410) {
                  await response.body?.cancel();
                  if (
                    hop === 0 &&
                    expiryMs !== null &&
                    expiryMs <= now() + CHESTERFIELD_EXPIRY_GRACE_MS
                  ) {
                    throw new ProviderRefusedDeferred({
                      failure: new ProviderFailure({
                        context: "Chesterfield donor photo",
                        fault: {
                          kind: "origin-unavailable",
                          status: response.status,
                          retryAfterMs: CHESTERFIELD_EXPIRED_PHOTO_COOLDOWN_MS,
                        },
                      }),
                      cooldown: {
                        delayMs: CHESTERFIELD_EXPIRED_PHOTO_COOLDOWN_MS,
                        doubling: true,
                        limitMs: 60 * 60_000,
                      },
                    });
                  }
                  throw new ChesterfieldPhotoUnavailable({
                    status: response.status,
                    detail: `HTTP ${response.status} from ${current.hostname}`,
                  });
                }
                if (
                  response.status === 429 ||
                  // A 500 still fails the read, as before.
                  (response.status !== 500 &&
                    isTransientOriginStatus(response.status))
                ) {
                  const retryAfter = parseRetryAfterMs(
                    response.headers.get("Retry-After"),
                    now(),
                  );
                  await response.body?.cancel();
                  if (response.status !== 429 && attempt < maxAttempts && !signal.aborted && mayResend(response.status)) {
                    await new Promise((resolve) =>
                      setTimeout(resolve, retryDelayMs * attempt),
                    );
                    continue;
                  }
                  const delayMs = Math.max(5 * 60_000, retryAfter);
                  throw new ProviderRefusedDeferred({
                    failure: new ProviderFailure({
                      context: "Chesterfield donor photo",
                      fault:
                        response.status === 429
                          ? {
                              kind: "rate-limited",
                              status: 429,
                              retryAfterMs: retryAfter > 0 ? retryAfter : null,
                            }
                          : {
                              kind: "origin-unavailable",
                              status: response.status,
                              retryAfterMs: retryAfter > 0 ? retryAfter : null,
                            },
                    }),
                    cooldown: {
                      delayMs,
                      doubling: true,
                      limitMs: 60 * 60_000,
                    },
                  });
                }
                let photo: DonorPhoto;
                try {
                  photo = await DonorPhoto.read(response);
                } catch (cause) {
                  if (cause instanceof DonorPhotoOversized)
                    throw new ChesterfieldPhotoUnavailable({
                      status: response.status,
                      detail: cause.message,
                    });
                  throw cause;
                }
                recordNative(read, {
                  kind: "image",
                  bytes: photo.bytes,
                  mime: photo.mime,
                  decoded: photo.hash,
                });
                return { kind: "photo" as const, photo };
              } catch (cause) {
                if (
                  ProviderChunkClock.isDeferral(cause) ||
                  cause instanceof ChesterfieldPhotoUnavailable ||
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
            throw new Error("Chesterfield donor photo exhausted retries");
          },
          catch: (cause): Error | ProviderRefusedDeferred | ChesterfieldPhotoUnavailable =>
            ProviderChunkClock.isDeferral(cause)
              ? (cause as ProviderRefusedDeferred)
              : cause instanceof ChesterfieldPhotoUnavailable
                ? cause
                : cause instanceof Error
                  ? cause
                  : new Error(String(cause)),
        }),
      );
      if (result.kind === "redirect") current = result.next;
      else {
        const hash = yield* Effect.tryPromise({
          try: () => photoStoreOperation(() => store.save(result.photo.bytes)),
          catch: (cause) =>
            cause instanceof Error ? cause : new Error(String(cause)),
        });
        if (hash !== result.photo.hash)
          return yield* Effect.fail(
            new Error(
              "Chesterfield preserved photo differs from the source bytes",
            ),
          );
        yield* Effect.tryPromise({
          try: () => photoStoreOperation(() => store.rememberUrl(raw, hash)),
          catch: (cause) =>
            cause instanceof Error ? cause : new Error(String(cause)),
        });
        return hash;
      }
    }
    return yield* Effect.fail(
      new Error(
        "Chesterfield photo exceeded four verified storage hops; refresh its native source reference before retrying",
      ),
    );
  });
}
