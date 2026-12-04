export const GOPULLIT_ORIGIN = "https://gopullit.com";
export const GOPULLIT_MAX_CATALOG_PAGES = 5_000;

export function gopullitPageUrl(page: number) {
  return GOPULLIT_ORIGIN + "/wp-json/apppresser/v1/inventory?page=" + page;
}

export function gopullitPageNumber(target: string) {
  const n = Number(URL.parse(target)?.searchParams.get("page"));
  return Number.isInteger(n) &&
    n >= 1 &&
    n <= GOPULLIT_MAX_CATALOG_PAGES &&
    target === gopullitPageUrl(n)
    ? n
    : null;
}

// JSON permits just these four whitespace characters outside an array.
export function emptyGopullitPage(text: string) {
  return /^[\x20\t\r\n]*\[[\x20\t\r\n]*\][\x20\t\r\n]*$/.test(text);
}
