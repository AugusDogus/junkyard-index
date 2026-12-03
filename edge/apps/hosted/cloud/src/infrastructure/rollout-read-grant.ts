import { createHash, timingSafeEqual } from "node:crypto";
import { Option, Schema } from "effect";
import { SiteAssetPath } from "./dashboard-asset.ts";
import { killeenDocumentPath } from "./killeen-document.ts";

const directoryPage = Schema.String.check(
  Schema.isPattern(
    /^\/(?:map|pricing|(?:cars|junkyards)(?:\/[a-z0-9]+(?:-[a-z0-9]+)*){0,2}|chains(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?)$/u,
  ),
);

const bearerGrant = {
  origin: Schema.String.check(
    Schema.isPattern(/^https:\/\/[a-z0-9-]+\.augusdogus\.workers\.dev$/u),
  ),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
} as const;

export const RolloutReadGrant = Schema.Struct({
  ...bearerGrant,
  issuedAt: Schema.Int,
  queries: Schema.Array(Schema.String),
  pages: Schema.optional(Schema.Array(directoryPage)),
});

export const readRolloutGrant = Schema.decodeUnknownOption(Schema.fromJsonString(RolloutReadGrant));
const asset = Schema.is(SiteAssetPath);

const expiringRead = {
  ...bearerGrant,
  issuedAt: Schema.Int,
  expiresAt: Schema.Int,
};

const finiteReadWindow = Schema.makeFilter(
  ({ issuedAt, expiresAt }: { issuedAt: number; expiresAt: number }) =>
    issuedAt >= 0 && expiresAt > issuedAt && expiresAt - issuedAt <= 30 * 86400000,
);

export const KilleenReadGrant = Schema.Struct(expiringRead).check(finiteReadWindow);

export const readKilleenGrant = Schema.decodeUnknownOption(Schema.fromJsonString(KilleenReadGrant));

function bearerMatches(authorization: string | undefined, sha256: string) {
  return (
    authorization?.startsWith("Bearer ") === true &&
    timingSafeEqual(
      createHash("sha256").update(authorization.slice(7)).digest(),
      Buffer.from(sha256, "hex"),
    )
  );
}

export function permitsKilleenRead(
  grant: Option.Option<typeof KilleenReadGrant.Type>,
  url: URL,
  method: string,
  cookie: string | undefined,
  authorization: string | undefined,
  now: number,
) {
  if (
    Option.isNone(grant) ||
    cookie !== undefined ||
    url.search ||
    !killeenDocumentPath(url.pathname)
  )
    return false;

  if (method !== "GET" && method !== "HEAD") return false;

  const { origin, issuedAt, expiresAt, sha256 } = grant.value;

  return (
    url.origin === origin &&
    now >= issuedAt &&
    now < expiresAt &&
    bearerMatches(authorization, sha256)
  );
}

const PricingAssetPath = SiteAssetPath.check(Schema.isPattern(/^\/_astro\//u));

export const PricingReadGrant = Schema.Struct({
  ...expiringRead,
  assets: Schema.Array(PricingAssetPath).check(Schema.isBetweenLength(1, 40)),
}).check(finiteReadWindow);

export const readPricingGrant = Schema.decodeUnknownOption(
  Schema.fromJsonString(PricingReadGrant),
  {
    onExcessProperty: "error",
  },
);

export function permitsPricingRead(
  grant: Option.Option<typeof PricingReadGrant.Type>,
  url: URL,
  method: string,
  cookie: string | undefined,
  authorization: string | undefined,
  now: number,
) {
  if (Option.isNone(grant) || cookie !== undefined || url.search) return false;

  if (method !== "GET" && method !== "HEAD") return false;

  const { origin, issuedAt, expiresAt, sha256, assets } = grant.value;

  return (
    url.origin === origin &&
    now >= issuedAt &&
    now < expiresAt &&
    (url.pathname === "/pricing" || assets.includes(url.pathname)) &&
    bearerMatches(authorization, sha256)
  );
}

const documents = new Set([
  "/",
  "/chains",
  "/favicon.svg",
  "/icon.png",
  "/apple-icon.png",
  "/api/dashboard/search-browse",
  "/api/dashboard/viewer",
  "/api/visitor-location",
  "/api/map/location-preference",
  "/api/auth/ok",
]);

export function permitsRolloutRead(
  grant: Option.Option<typeof RolloutReadGrant.Type>,
  url: URL,
  method: string,
  cookie: string | undefined,
  authorization: string | undefined,
  now: number,
) {
  if (Option.isNone(grant) || cookie || (method !== "GET" && method !== "HEAD")) return false;

  const { origin, issuedAt, sha256, queries, pages } = grant.value;

  if (url.origin !== origin || now < issuedAt || now >= issuedAt + 15 * 60_000) return false;

  if (url.pathname === "/search" || url.pathname === "/api/dashboard/search") {
    const parameters = new URLSearchParams(url.search);
    parameters.sort();

    if (!queries.includes(parameters.toString())) return false;
  } else if (
    url.search ||
    !(documents.has(url.pathname) || asset(url.pathname) || pages?.includes(url.pathname))
  ) {
    return false;
  }

  return bearerMatches(authorization, sha256);
}
