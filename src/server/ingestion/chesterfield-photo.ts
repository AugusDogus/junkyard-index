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
import { Effect } from "effect";
import { z } from "zod";
import { DonorPhoto, DonorPhotoOversized } from "./donor-photo";
import type { DonorPhotoStore } from "./donor-photo-store";
import type { ProviderRequestGate } from "./provider-http-client";

const payload = z.object({
  _rails: z.object({
    message: z.string().min(1).max(1024),
    pur: z.enum(["blob_id", "variation"]),
  }),
});

/** Inspect a native signed reference without changing its signature or expiry. */
export function chesterfieldPhotoIdentity(raw: string): string | null {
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
    return values[0]?.pur === "blob_id" && values[1]?.pur === "variation"
      ? values[0].message
      : null;
  } catch {
    return null;
  }
}

/** The private native archive accepts photo bodies up to 4,000,000 bytes. */
const archivedPhotoBytes = 4_000_000;

/** Native evidence is the provider's exact response, never a downscale. A
 * larger source is not sent, so its chunk keeps no evidence receipt. */
export function chesterfieldPhotoEvidence(photo: DonorPhoto) {
  const source = DonorPhoto.source(photo);
  return source.bytes.length > archivedPhotoBytes
    ? null
    : {
        kind: "image" as const,
        bytes: source.bytes,
        mime: source.mime,
        decoded: source.hash,
      };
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

export type ChesterfieldPhoto =
  | { status: "preserved"; hash: string }
  /** Beyond the shared download, decode or re-encode guard: list the donor
   * without its photo. Large photos within the guards are downscaled. */
  | { status: "oversized"; detail: string };

/** Fetch only published URLs through verified hosts. Never synthesize a renewal. */
export function preserveChesterfieldPhoto(
  raw: string,
  store: DonorPhotoStore,
  gate: ProviderRequestGate,
  yard?: ChesterfieldYardName,
  stock?: string,
) {
  return Effect.gen(function* () {
    if (!chesterfieldPhotoIdentity(raw))
      return yield* Effect.fail(
        new Error(
          "Chesterfield donor photo has no verified native blob identity",
        ),
      );
    const donor = catalogDonor(yard, stock, raw);
    let predecessor: string | null = null;
    const cached = yield* Effect.tryPromise({
      try: () => photoStoreOperation(() => store.findByUrl(raw)),
      catch: (cause) =>
        cause instanceof Error ? cause : new Error(String(cause)),
    });
    if (cached !== null) {
      recordCached(donor, cached);
      return { status: "preserved", hash: cached } satisfies ChesterfieldPhoto;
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
            let photo: DonorPhoto;
            try {
              photo = await DonorPhoto.read(response);
            } catch (cause) {
              if (cause instanceof DonorPhotoOversized)
                return { kind: "oversized" as const, detail: cause.message };
              throw cause;
            }
            const evidence = chesterfieldPhotoEvidence(photo);
            if (evidence) recordNative(read, evidence);
            return { kind: "photo" as const, photo };
          },
          catch: (cause) =>
            cause instanceof Error ? cause : new Error(String(cause)),
        }),
      );
      if (result.kind === "redirect") current = result.next;
      else if (result.kind === "oversized")
        return {
          status: "oversized",
          detail: result.detail,
        } satisfies ChesterfieldPhoto;
      else {
        const hash = yield* Effect.tryPromise({
          try: () => photoStoreOperation(() => store.save(result.photo.bytes)),
          catch: (cause) =>
            cause instanceof Error ? cause : new Error(String(cause)),
        });
        if (hash !== result.photo.hash)
          return yield* Effect.fail(
            new Error(
              "Chesterfield preserved photo differs from the parsed bytes",
            ),
          );
        yield* Effect.tryPromise({
          try: () => photoStoreOperation(() => store.rememberUrl(raw, hash)),
          catch: (cause) =>
            cause instanceof Error ? cause : new Error(String(cause)),
        });
        return { status: "preserved", hash } satisfies ChesterfieldPhoto;
      }
    }
    return yield* Effect.fail(
      new Error(
        "Chesterfield photo exceeded four verified storage hops; refresh its native source reference before retrying",
      ),
    );
  });
}
