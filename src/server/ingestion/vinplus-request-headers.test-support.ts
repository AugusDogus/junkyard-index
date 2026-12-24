import { expect } from "bun:test";
import { BrowserUserAgents } from "./browser-user-agents";

const VINPLUS_API_PREFIX =
  "https://inventory-search-api-581547763015.us-central1.run.app/";

/** Asserts a request's headers: the public app's for the VinPlus API, with
 * `appUrl` as Referer and a rotated current browser User-Agent from
 * `BrowserUserAgents`, and `otherUserAgent` (when given) for any other host. */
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
  expect(BrowserUserAgents.isFromPool(userAgent)).toBe(true);
  expect({
    accept: headers.get("Accept"),
    origin: headers.get("Origin"),
    referer: headers.get("Referer"),
  }).toEqual({
    accept: "application/json, text/plain, */*",
    origin: "https://vinplus.texnrewards.com",
    referer: appUrl,
  });
}
