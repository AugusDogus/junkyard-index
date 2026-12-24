import { BrowserProfiles } from "./browser-profiles";
import { VINPLUS_API } from "./vinplus-configuration";

const VINPLUS_APP_ORIGIN = "https://vinplus.texnrewards.com";

/**
 * Coherent browser headers the public VinPlus app sends to the VinPlus API,
 * shared by every VinPlus-backed source (VinPlus, Littleton, Joliet, Pipes,
 * Pickers, and Tri-State U-Wrench). Uses the chunk's sticky `BrowserProfile`
 * so every request within a chunk carries one internally consistent browser
 * fingerprint (`User-Agent`, matching Chromium `Sec-CH-UA*` or omitted for
 * Firefox/Safari, `Accept-Language`, `Sec-Fetch-*`, `Origin`, `Referer`).
 */
export const VinplusRequestHeaders = {
  /** Coherent cross-origin API headers for a VinPlus API request on behalf of
   * `appUrl` (or the app root when unknown), and none for any other host. */
  forUrl(url: string, appUrl: string | undefined): Record<string, string> {
    if (new URL(url).origin !== VINPLUS_API) return {};
    return BrowserProfiles.apiHeaders(BrowserProfiles.current(), {
      origin: VINPLUS_APP_ORIGIN,
      referer: appUrl ?? VINPLUS_APP_ORIGIN + "/",
      fetchSite: "cross-site",
    });
  },
} as const;
