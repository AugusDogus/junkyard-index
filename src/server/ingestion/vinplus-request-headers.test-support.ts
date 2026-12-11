import { expect } from "bun:test";

const VINPLUS_API_PREFIX =
  "https://inventory-search-api-581547763015.us-central1.run.app/";

/** Asserts a request's headers: the public app's for the VinPlus API, with
 * `appUrl` as Referer, and `otherUserAgent` (when given) for any other host. */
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
  expect({
    userAgent: headers.get("User-Agent"),
    accept: headers.get("Accept"),
    origin: headers.get("Origin"),
    referer: headers.get("Referer"),
  }).toEqual({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    accept: "application/json, text/plain, */*",
    origin: "https://vinplus.texnrewards.com",
    referer: appUrl,
  });
}
