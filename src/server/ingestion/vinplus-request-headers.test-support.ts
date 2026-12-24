import { expect } from "bun:test";
import { BrowserProfiles } from "./browser-profiles";

const VINPLUS_API_PREFIX =
  "https://inventory-search-api-581547763015.us-central1.run.app/";

/** Asserts a request's headers: the public app's coherent browser profile for
 * the VinPlus API (with `appUrl` as Referer, matching Chromium `Sec-CH-UA*` or
 * absent for Firefox/Safari, and cross-site CORS `Sec-Fetch-*`), and
 * `otherUserAgent` (when given) for any other host. */
export function expectVinplusRequestHeaders(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  appUrl: string,
  otherUserAgent?: string,
) {
  const url = input instanceof Request ? input.url : String(input);
  const headers = new Headers(init?.headers);
  if (!url.startsWith(VINPLUS_API_PREFIX)) {
    if (otherUserAgent !== undefined)
      expect(headers.get("User-Agent")).toBe(otherUserAgent);
    return;
  }
  const userAgent = headers.get("User-Agent");
  expect(BrowserProfiles.isValidUserAgent(userAgent)).toBe(true);
  if (userAgent?.includes("Chrome/")) {
    expect(headers.get("Sec-CH-UA")).toContain('"Chromium";v=');
    expect(headers.get("Sec-CH-UA-Mobile")).toBe("?0");
    expect(headers.get("Sec-CH-UA-Platform")).toMatch(
      /^"(?:Windows|macOS|Linux)"$/,
    );
  } else {
    expect(headers.get("Sec-CH-UA")).toBeNull();
    expect(headers.get("Sec-CH-UA-Mobile")).toBeNull();
    expect(headers.get("Sec-CH-UA-Platform")).toBeNull();
  }
  expect({
    accept: headers.get("Accept"),
    origin: headers.get("Origin"),
    referer: headers.get("Referer"),
    fetchDest: headers.get("Sec-Fetch-Dest"),
    fetchMode: headers.get("Sec-Fetch-Mode"),
    fetchSite: headers.get("Sec-Fetch-Site"),
  }).toEqual({
    accept: "application/json, text/plain, */*",
    origin: "https://vinplus.texnrewards.com",
    referer: appUrl,
    fetchDest: "empty",
    fetchMode: "cors",
    fetchSite: "cross-site",
  });
}
