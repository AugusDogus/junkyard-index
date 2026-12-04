export const CENTRAL_ORIGIN = "https://centralautoliq.com";
export const CENTRAL_MAKES = CENTRAL_ORIGIN + "/used-parts/";
export const CENTRAL_IMAGE_PREFIX = "https://da8h1v3w8q6n5.cloudfront.net/dd15/images/";

/** Validate literal controls without constructing or decoding native routes. */
export function centralBrowsePath(raw: string, depth: 1 | 2): string | null {
  const url = URL.parse(raw, CENTRAL_ORIGIN);

  if (
    !url ||
    url.origin !== CENTRAL_ORIGIN ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/used-parts\/[^/]+(?:\/[^/]+)?\/?$/.test(url.pathname) ||
    url.pathname.split("/").filter(Boolean).length !== depth + 1
  )
    return null;

  return url.pathname;
}
