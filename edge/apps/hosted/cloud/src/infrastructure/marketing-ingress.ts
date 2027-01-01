import { isSiteAssetPath } from "./dashboard-asset.ts";
import {
  isOgImagePath,
  ogImagePrefix,
  socialCardPath,
} from "@junkyard-index/marketing/social-card";
import { photoPrefix } from "../photos/donor-photo.ts";
import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { protectedRoute } from "../account/guest-route.ts";
import { Schema } from "effect";
import { statusPath } from "../status/path.ts";

const productionOrigins = new Set(["https://junkyardindex.com", "https://www.junkyardindex.com"]);

export const RehearsalOrigin = Schema.String.check(
  Schema.makeFilter((value) => {
    const url = URL.parse(value);

    if (!url || value !== url.origin || productionOrigins.has(value)) return false;

    return (
      (url.protocol === "https:" &&
        !url.port &&
        /^[a-z0-9-]+\.junkyardindex\.com$/u.test(url.hostname)) ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))
    );
  }),
);

export const PreviewOrigin = Schema.String.check(
  Schema.makeFilter((value) => {
    const url = URL.parse(value);

    return (
      Boolean(url) &&
      value === url?.origin &&
      url.protocol === "https:" &&
      !url.port &&
      /^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/u.test(url.hostname)
    );
  }),
);

export const readStage = (setting: string | undefined, origin: string) => {
  if (setting === "production" && productionOrigins.has(origin)) return "production";

  if (setting === "preview" && Schema.is(PreviewOrigin)(origin)) return "verification";

  if (setting === origin && Schema.is(RehearsalOrigin)(origin)) return "verification";

  return "private";
};

export function buyerCacheControl(
  stage: ReturnType<typeof readStage>,
  path: string,
  status: number,
) {
  if (
    status === 200 &&
    (path.startsWith("/api/bounties/for-yard/") ||
      path === "/api/bounties/nearby" ||
      path === "/api/bounties/shipping-yards")
  ) {
    return "public, max-age=60, s-maxage=60";
  }

  return stage === "production" &&
    status === 200 &&
    (isSiteAssetPath(path) || path === socialCardPath)
    ? "public, max-age=31536000, immutable"
    : "private, no-store";
}

/**
 * Public pages whose signed-out copy the browser may keep, so Back restores it at
 * once. `no-store` disables that. Account, invite and signed-in pages stay
 * `no-store`: they must not reappear after sign-out.
 */
export const isRestorableGuestPage = (path: string, documents: ReadonlySet<string>) =>
  path === "/" ||
  path === "/search" ||
  path === "/bounties" ||
  documents.has(path) ||
  /^\/(?:cars|chains|junkyards)\//u.test(path);

const publicApis = new Set([
  "/mcp",
  "/api/dashboard/search",
  "/api/dashboard/search-filters",
  "/api/dashboard/search-browse",
  "/api/dashboard/viewer",
  "/api/dashboard/zip",
  "/api/visitor-location",
  "/api/map/location-preference",
  "/api/yard-os/vin-decode",
  "/yard-os/manifest.webmanifest",
  "/api/bounties",
  "/api/bounties/handoff",
  "/api/bounties/nearby",
  "/api/bounties/shipping-yards",
]);

export const isPhotoRead = (path: string) =>
  path.startsWith(photoPrefix) || path.startsWith("/api/yard-photos/");

const LEGACY_EXPERIMENT_COOKIE = /(?:^|;\s*)jyi_exp=/u;

export function hasLegacyExperimentCookie(cookieHeader: string | undefined): boolean {
  return Boolean(cookieHeader && LEGACY_EXPERIMENT_COOKIE.test(cookieHeader));
}

export function clearLegacyExperimentCookie(secure: boolean): string {
  return "jyi_exp=; Path=/; Max-Age=0; SameSite=Lax" + (secure ? "; Secure" : "");
}

export const isBuyerRead = (path: string, documents: ReadonlySet<string>) =>
  documents.has(path) ||
  publicApis.has(path) ||
  statusPath(path) !== undefined ||
  isPhotoRead(path) ||
  isOgImagePath(path) ||
  path.startsWith(`${ogImagePrefix}/`) ||
  path === "/search" ||
  path === "/yard-os" ||
  path === "/yard-os/demo" ||
  path.startsWith("/yard-os/invite/") ||
  path === "/bounties" ||
  path.startsWith("/api/bounties/for-yard/") ||
  /^\/(?:cars|chains|junkyards|inventory|assets|_astro|for|api\/for|api\/public\/yards)\//u.test(
    path,
  );

export function rehearsalOwner(url: URL) {
  const target = new URL(url);

  if (target.pathname !== "/") target.pathname = target.pathname.replace(/\/$/u, "");
  const auth = AuthPage.fromPath(target.pathname);

  if (auth) return AuthPage.handoff(auth, target.search);

  const account = protectedRoute(target);

  if (account) return AuthPage.site + account.returnTo;

  if (target.pathname === "/contact" || target.pathname === "/request-yard")
    return AuthPage.site + target.pathname;
}
