import { BrowserUserAgents } from "./browser-user-agents";
import { VINPLUS_API } from "./vinplus-configuration";

const VINPLUS_APP_ORIGIN = "https://vinplus.texnrewards.com";

/**
 * The headers the public VinPlus app's browser sends to the VinPlus API, which
 * every source on that API (VinPlus, Littleton, Joliet, Pipes, Pickers and
 * Tri-State U-Wrench) sends the same way. Because the VinPlus API maintains an
 * exact-string User-Agent blocklist returning HTTP 429 "Too many searches"
 * against static UAs (`Firefox/157.0`, `Chrome/120.0.0.0`, `Chrome/142.0.0.0`),
 * each API request rotates through `BrowserUserAgents.next()` while keeping
 * polite shared-origin serialization and 1600 ms pacing. Origin and Referer
 * mirror the app's cross-origin fetch.
 */
export const VinplusRequestHeaders = {
  /** The app's headers for a request to the VinPlus API on behalf of the
   * tenant app page `appUrl` (the app's root when no tenant is known), and
   * none for any other host, whose client keeps its own. */
  forUrl(url: string, appUrl: string | undefined): Record<string, string> {
    if (new URL(url).origin !== VINPLUS_API) return {};
    return {
      "User-Agent": BrowserUserAgents.next(),
      Accept: "application/json, text/plain, */*",
      Origin: VINPLUS_APP_ORIGIN,
      Referer: appUrl ?? VINPLUS_APP_ORIGIN + "/",
    };
  },
} as const;
