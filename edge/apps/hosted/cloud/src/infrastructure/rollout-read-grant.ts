import { createHash, timingSafeEqual } from "node:crypto";
import { Option, Schema } from "effect";
import { SiteAssetPath } from "./dashboard-asset.ts";

const directoryPage = Schema.String.check(
  Schema.isPattern(
    /^\/(?:map|pricing|(?:cars|junkyards)(?:\/[a-z0-9]+(?:-[a-z0-9]+)*){0,2}|chains(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?)$/u,
  ),
);

export const RolloutReadGrant = Schema.Struct({
  origin: Schema.String.check(
    Schema.isPattern(/^https:\/\/[a-z0-9-]+\.augusdogus\.workers\.dev$/u),
  ),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  issuedAt: Schema.Int,
  queries: Schema.Array(Schema.String),
  pages: Schema.optional(Schema.Array(directoryPage)),
});

export const readRolloutGrant = Schema.decodeUnknownOption(Schema.fromJsonString(RolloutReadGrant));
const asset = Schema.is(SiteAssetPath);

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

  if (!authorization?.startsWith("Bearer ")) return false;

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

  return timingSafeEqual(
    createHash("sha256").update(authorization.slice(7)).digest(),
    Buffer.from(sha256, "hex"),
  );
}
