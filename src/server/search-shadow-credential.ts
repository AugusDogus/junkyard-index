import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ALGOLIA_SEARCH_INDEX_NAMES, SEARCH_CONFIG } from "~/lib/constants";
import { HiddenSources } from "~/lib/hidden-source";
import { INGESTION_SOURCES } from "~/lib/ingestion-source";
import { SEARCH_KEY_LIFETIME_SECONDS } from "./search-api-key";

const cap = String(SEARCH_CONFIG.FREE_VISIBLE_RESULTS_LIMIT);
const integer = z.string().regex(/^\d{1,12}$/);
const common = {
  userToken: z.string().regex(/^[0-9a-f]{32}$/),
  validUntil: integer,
  restrictIndices: z.literal(ALGOLIA_SEARCH_INDEX_NAMES.join(",")),
  filters: z.string().optional(),
};
const restrictions = z.union([
  z
    .object({
      ...common,
      hitsPerPage: z.literal(cap),
      page: z.literal("0"),
      offset: z.literal("0"),
      length: z.literal(cap),
    })
    .strict(),
  z.object(common).strict(),
]);

/** Invoke only on the exact credential in a trusted, successful transport attempt.
 * A browser submission cannot establish that such an attempt took place.
 * Discard the credential, visitor token and expiry before emitting evidence.
 */
export function verifyShadowCredential(input: {
  credential: string;
  parentKey: string;
  sentAtMs: number;
}) {
  const unknown = { status: "unverified" } as const;
  if (
    !input.parentKey ||
    !Number.isSafeInteger(input.sentAtMs) ||
    input.sentAtMs < 0 ||
    input.credential.length > 16384 ||
    input.credential.length < 90
  )
    return unknown;
  const wire = Buffer.from(input.credential, "base64");
  if (wire.toString("base64") !== input.credential) return unknown;
  const hex = wire.subarray(0, 64).toString("utf8");
  if (!/^[0-9a-f]{64}$/.test(hex)) return unknown;
  const signed = wire.subarray(64);
  const signature = createHmac("sha256", input.parentKey)
    .update(signed)
    .digest();
  if (!timingSafeEqual(signature, Buffer.from(hex, "hex"))) return unknown;
  const pairs = [...new URLSearchParams(signed.toString("utf8"))];
  if (new Set(pairs.map(([key]) => key)).size !== pairs.length) return unknown;
  const parsed = restrictions.safeParse(Object.fromEntries(pairs));
  if (!parsed.success) return unknown;
  const until = Number(parsed.data.validUntil),
    now = Math.floor(input.sentAtMs / 1000);
  if (until <= now || until > now + SEARCH_KEY_LIFETIME_SECONDS) return unknown;
  const filter = parsed.data.filters;
  const hidden = HiddenSources.of(
    INGESTION_SOURCES.filter((source) =>
      filter?.includes('NOT source:"' + source + '"'),
    ),
  );
  if (HiddenSources.algoliaFilter(hidden) !== filter) return unknown;
  if ("hitsPerPage" in parsed.data)
    return {
      status: "verified",
      credential: "secured",
      access: "free",
      hiddenSources: hidden.list,
    } as const;
  // Both paid tiers have identical signed restrictions. UI tier has a different authority.
  return {
    status: "verified",
    credential: "secured",
    access: "paid",
    hiddenSources: hidden.list,
  } as const;
}
