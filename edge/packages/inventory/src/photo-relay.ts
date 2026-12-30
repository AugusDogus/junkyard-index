import { parseProviderUrl } from "./provider-url.ts";

/**
 * The photo CDN many yards' sites share (31 yards, among them Allied, Pratt
 * and Linders, on 2026-11-29). It serves any request with a User-Agent but answers 403 to one
 * without, which is how wsrv fetches. So wsrv reads these photos through
 * /api/yard-photos, which fetches them with a User-Agent.
 */
const CDN_ORIGIN = "https://da8h1v3w8q6n5.cloudfront.net";

// Every live photo on the CDN had this shape on 2026-11-29 (74,114 rows).
const PHOTO_PATH = /^\/[a-z]{2}\d{2}\/images\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.jpe?g$/;
const RELAY_PATH = "/api/yard-photos";

/**
 * Photo CDNs that either block wsrv's requests or already serve right-sized
 * thumbnails directly to browsers (e.g. Row52 ~50-75 KB JPEGs, Vander Haag's
 * `/640/*.JPG`, U-Pull And Save's `/medium/*.jpg` on CloudFront, and Nordstrom's
 * Ewe Pullet `/carphotos/202L/*.jpg`). Skip wsrv so browsers load directly
 * without cold-cache proxy latency or 404 + ORB fallback delays.
 */
const DIRECT_BROWSER_ORIGINS = new Set([
  "https://cdn.row52.com",
  "https://pix.vanderhaags.com",
  "https://static.u-pullandsave.com",
  "https://www.nordstromsauto.com",
  "https://www.lomoca.com",
]);

const PRE_RESIZED_ORIGIN = "https://cdn.pypapps.com";

export const YardPhotoRelay = {
  /** Resolve the encoded catch-all pathname against the shared photo CDN. */
  upstreamUrl(path: string): URL | null {
    if (!path.startsWith(RELAY_PATH + "/")) return null;

    let pathname: string;

    try {
      pathname = decodeURIComponent(path.slice(RELAY_PATH.length));
    } catch {
      return null;
    }

    return PHOTO_PATH.test(pathname) ? new URL(pathname, CDN_ORIGIN) : null;
  },
  /**
   * The URL wsrv should read a photo from: the photo itself, or the relay
   * for a CDN photo. Null for hosts that block wsrv, already serve right-sized
   * browser thumbnails, or CDN paths the relay does not serve.
   */
  wsrvSource(src: string, appOrigin: string): string | null {
    const url = parseProviderUrl(src);

    if (url && DIRECT_BROWSER_ORIGINS.has(url.origin)) return null;

    if (url && url.origin === PRE_RESIZED_ORIGIN && url.searchParams.has("w")) return null;

    if (url?.origin !== CDN_ORIGIN) return src;

    return !url.search && !url.hash && PHOTO_PATH.test(url.pathname)
      ? new URL(RELAY_PATH + url.pathname, appOrigin).href
      : null;
  },
} as const;
