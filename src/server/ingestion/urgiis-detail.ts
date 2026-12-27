import {
  iisAttribute,
  iisClass,
  iisElements,
  iisRegion,
  iisText,
} from "./iis-html";
import { iisDocument } from "./urgiis-catalog";
import type { UrgiisTenant } from "./urgiis-tenant";

const values = (html: string, name: string) =>
  [...html.matchAll(/<input\b[^>]*>/gi)].flatMap(([tag]) =>
    iisAttribute(tag, "name") === name
      ? [iisAttribute(tag, "value") ?? ""]
      : [],
  );
const pageVins = (html: string) =>
  iisElements(html, "li", (tag) => iisClass(tag, "iispartpagevin"))
    .map(({ body }) =>
      iisText(body)
        .replace(/^VIN\s*:\s*/i, "")
        .trim()
        .toUpperCase(),
    )
    .filter(Boolean);

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasAlphaNumToken = (haystack: string, needle: string) =>
  needle.length > 0 &&
  new RegExp(
    `(?<![A-Za-z0-9])${escapeRegex(needle)}(?![A-Za-z0-9])`,
    "i",
  ).test(haystack);

const hasYearToken = (haystack: string, year: string) =>
  year.length > 0 &&
  new RegExp(`(?<!\\d)${escapeRegex(year)}(?!\\d)`).test(haystack);

/**
 * Checks whether an HTTP 200 detail page with 0 listed part rows still renders
 * the live vehicle parts template for `expected.stock` and `expected.year`
 * inside `#iiscont` (as distinct from the sold-car `cstm-error-page-unit`
 * "No Results.." page or the timed-out model template "No Results Found.").
 */
function zeroPartsDetailPresence(
  html: string,
  expected: { stock: string; year: string; vins: readonly string[] },
): "listed" | null {
  let container: string;
  try {
    container = iisRegion(html, (tag) => iisAttribute(tag, "id") === "iiscont");
  } catch {
    return null;
  }
  const hasPartsSurface =
    /<[a-z][^>]*\bid\s*=\s*["']products["'][^>]*>/i.test(container) ||
    /<div\b[^>]*\bclass\s*=\s*["'][^"']*\biisnopartsmatching\b[^"']*["'][^>]*>/i.test(
      container,
    ) ||
    /<table\b[^>]*\bid\s*=\s*["']large["'][^>]*>/i.test(container);
  if (!hasPartsSurface) return null;

  const headings = iisElements(container, "h1")
    .map(({ body }) => iisText(body))
    .filter(Boolean);
  const activeBreadcrumbs = iisElements(
    container,
    "li",
    (tag) => iisClass(tag, "breadcrumb-item") && iisClass(tag, "active"),
  )
    .map(({ body }) => iisText(body))
    .filter(Boolean);
  const vins = new Set(
    expected.vins.map((v) => v.trim().toUpperCase()).filter(Boolean),
  );
  const observedVins = pageVins(container);

  if (!headings.length && !activeBreadcrumbs.length) return null;

  const headingMatches =
    headings.length > 0 &&
    headings.some(
      (h) =>
        hasYearToken(h, expected.year) && hasAlphaNumToken(h, expected.stock),
    );
  const breadcrumbConflicts = activeBreadcrumbs.some(
    (crumb) => crumb.toUpperCase() !== expected.stock.toUpperCase(),
  );
  const vinConflicts =
    vins.size > 0 && observedVins.some((vin) => !vins.has(vin));

  if (!headingMatches || breadcrumbConflicts || vinConflicts)
    throw new Error(
      `IIS detail page lists heading ${headings.join(" | ") || "none"}, breadcrumb ${activeBreadcrumbs.join(", ") || "none"}, VIN ${[...new Set(observedVins)].join(", ") || "none"}; expected stock ${expected.stock}, year ${expected.year}${vins.size ? ", VIN " + [...vins].join(", ") : ""}`,
    );
  return "listed";
}

/**
 * Whether a car's native detail page (/parts/MAKE/MODEL/STOCK/YEAR) still
 * lists it. Every listed part row carries the car's stock and year as form
 * inputs, and its VIN. A live car with 0 listed parts still renders the
 * `#iiscont` parts template with its matching year/stock heading and
 * breadcrumb. Once the car is gone the page has no part rows and renders
 * "No Results.. Try Browsing Our Parts Or Search Again" (Norb's, November 27,
 * 2026: a sold 2006 Lucerne and an unknown stock). Anything else, including
 * the model template's "No Results Found." or part rows for another car, is
 * not evidence either way and throws.
 */
export function urgiisDetailPresence(
  raw: string,
  tenant: UrgiisTenant,
  expected: { stock: string; year: string; vins: readonly string[] },
): "listed" | "gone" {
  const html = iisDocument(raw, tenant);
  const stocks = values(html, "stockno");
  const years = values(html, "yearin");
  if (stocks.length || years.length) {
    const vins = new Set(
      expected.vins.map((v) => v.trim().toUpperCase()).filter(Boolean),
    );
    if (
      !stocks.length ||
      !years.length ||
      stocks.some((s) => s !== expected.stock) ||
      years.some((y) => y !== expected.year) ||
      (vins.size > 0 && pageVins(html).some((vin) => !vins.has(vin)))
    )
      throw new Error(
        `IIS detail page lists stock ${[...new Set(stocks)].join(", ") || "none"}, year ${[...new Set(years)].join(", ") || "none"}, VIN ${[...new Set(pageVins(html))].join(", ") || "none"}; expected stock ${expected.stock}, year ${expected.year}${vins.size ? ", VIN " + [...vins].join(", ") : ""}`,
      );
    return "listed";
  }
  if (
    /No Results\.\.\s*Try Browsing Our Parts Or Search Again/i.test(
      iisText(html),
    )
  )
    return "gone";
  const zeroParts = zeroPartsDetailPresence(html, expected);
  if (zeroParts !== null) return zeroParts;
  throw new Error(
    "IIS detail page has neither part rows nor its native no-results message",
  );
}

/** The site's image bucket can be shared by several physical yards. Use the
 * native part seller and SKU prefix, never stock prefixes or the site's address. */
export function urgiisDetailSeller(
  raw: string,
  tenant: UrgiisTenant,
  expected: { stock: string; year: string; vin: string },
): string | null {
  const html = iisDocument(raw, tenant);
  if (tenant.attribution.kind !== "seller")
    throw new Error(
      "IIS detail attribution requires qualified seller-to-yard mappings",
    );
  const inputs = [...html.matchAll(/<input\b[^>]*>/gi)].map(([tag]) => tag);
  const values = (name: string) =>
    inputs.flatMap((tag) =>
      iisAttribute(tag, "name") === name
        ? [iisAttribute(tag, "value") ?? ""]
        : [],
    );
  const matches = (name: string, expected: string) => {
    const supplied = values(name);
    return supplied.length > 0 && supplied.every((v) => v === expected);
  };
  if (!matches("stockno", expected.stock) || !matches("yearin", expected.year))
    return null;
  const vins = iisElements(html, "li", (tag) => iisClass(tag, "iispartpagevin"))
    .map(({ body }) =>
      iisText(body)
        .replace(/^VIN\s*:\s*/i, "")
        .trim()
        .toUpperCase(),
    )
    .filter(Boolean);
  if (vins.some((vin) => vin !== expected.vin.trim().toUpperCase()))
    return null;
  const sellers = values("sellingurgid");
  const prefixes = iisElements(html, "li", (tag) =>
    iisClass(tag, "iis-lisku"),
  ).map(({ body }) => {
    const match = iisText(body).match(/^SKU:\s*([A-Z]{2}\d{2})\d+$/);
    return match?.[1] ?? null;
  });
  if (!sellers.length || !prefixes.length || prefixes.some((p) => p === null))
    return null;
  const claims = new Set([...sellers, ...prefixes]);
  const seller = [...claims][0];
  return seller &&
    claims.size === 1 &&
    Object.hasOwn(tenant.attribution.sellerYards, seller)
    ? seller
    : null;
}
