import { VINPLUS_API } from "./vinplus-configuration";

const VINPLUS_APP_ORIGIN = "https://vinplus.texnrewards.com";

/**
 * The headers the public VinPlus app's browser sends to the VinPlus API, which
 * every source on that API (VinPlus, Littleton, Joliet, Pipes, Pickers and
 * Tri-State U-Wrench) sends the same way. From Dec 11 07:00 UTC the API
 * answered the first search from our Firefox 157 and default Chrome 120
 * User-Agents with HTTP 429 "Too many searches" and no Retry-After. Probes on
 * Dec 11 (19:09-19:10 UTC) showed the User-Agent decides it: Firefox with
 * only Origin or only Referer added still got 429, and Chrome 142 with
 * neither got 200. Origin and Referer mirror the app's cross-origin fetch.
 */
export const VinplusRequestHeaders = {
  /** The app's headers for a request to the VinPlus API on behalf of the
   * tenant app page `appUrl` (the app's root when no tenant is known), and
   * none for any other host, whose client keeps its own. */
  forUrl(url: string, appUrl: string | undefined): Record<string, string> {
    if (new URL(url).origin !== VINPLUS_API) return {};
    return {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
      Accept: "application/json, text/plain, */*",
      Origin: VINPLUS_APP_ORIGIN,
      Referer: appUrl ?? VINPLUS_APP_ORIGIN + "/",
    };
  },
} as const;
