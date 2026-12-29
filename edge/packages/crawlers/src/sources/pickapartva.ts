import {
  URG_NO_RESULTS_NOTICE,
  createUrgPaginatedCardsSource,
  parseUrgSelectByClass,
  readUrgText,
  verifyUrgFacilityScope,
  verifyUrgSearchForm,
  type UrgPaginatedCardsYardSpec,
} from "../platforms/urg-self-service.ts";

const ORIGIN = "https://pickapartva.com";
const CATALOG_URL = `${ORIGIN}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=1`;
const COMBINED_URG_ID = "TT87,UU81";
const MAX_PAGES = 15;
const MAKE_PATTERN = /^[A-Z0-9]+(?:[ -][A-Z0-9]+)*$/u;

const MAKE_GROUPS: ReadonlyMap<string, readonly string[]> = new Map([
  ["DATSUN", ["DATSUN", "NISSAN"]],
]);

const encodeMakePath = (make: string): string => make.replaceAll(" ", "_");

function isUsableText(raw: string): boolean {
  return (
    raw.length <= 100 &&
    /[a-z0-9]/iu.test(raw) &&
    !/^(?:other|unknown|none|null|undefined|n\/?a|0+)$/iu.test(raw.trim())
  );
}

function parseStock(raw: string): string | null {
  return /^(?:PAP|STK)\d{6}$/u.test(raw) ? raw : null;
}

function parseRow(raw: string): string | null {
  return isUsableText(raw) && /^[A-Z0-9][A-Z0-9 -]{0,39}$/iu.test(raw) ? raw : null;
}

function parsePhoto(rawUrl: string | null, yardCode: string, stock: string | null): string | null {
  const url = rawUrl === null ? null : URL.parse(rawUrl);

  return stock !== null &&
    url !== null &&
    url.origin === "https://da8h1v3w8q6n5.cloudfront.net" &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    url.search.length === 0 &&
    url.hash.length === 0 &&
    url.pathname.startsWith(`/${yardCode.toLowerCase()}/images/${stock}/${stock}-`) &&
    /\.(?:jpg|jpeg|png)$/iu.test(url.pathname)
    ? url.href
    : null;
}

function parseCatalogPageUrl(rawUrl: string) {
  const url = URL.parse(rawUrl, ORIGIN);

  if (
    url === null ||
    url.origin !== ORIGIN ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0 ||
    url.pathname !== "/inventory/ANY/ANY/"
  ) {
    return null;
  }

  const rawPage = url.searchParams.get("pagenum") ?? "";

  if (!/^[1-9]\d*$/u.test(rawPage)) return null;
  const page = Number(rawPage);
  const entries = [...url.searchParams.entries()];

  if (
    page > MAX_PAGES ||
    entries.length !== 3 ||
    url.searchParams.get("k") !== "1" ||
    url.searchParams.get("id") !== "ANY" ||
    new Set(entries.map(([k]) => k)).size !== 3
  ) {
    return null;
  }

  return { page, canonicalUrl: url.href };
}

const YARDS: readonly UrgPaginatedCardsYardSpec[] = [
  {
    code: "TT87",
    locationLabel: "Fredericksburg",
    name: "Pick-A-Part Recycled Auto Parts - Fredericksburg",
    operator: "Pick-A-Part Recycled Auto Parts",
    address: "9001 Patriot Hwy",
    city: "Fredericksburg",
    state: "VA",
    postalCode: "22407",
    phone: "540-693-1028",
    email: null,
    lat: 38.271385,
    lng: -77.492726,
    websiteUrl: CATALOG_URL,
    initialMinimumCount: 1_732,
  },
  {
    code: "UU81",
    locationLabel: "Stafford",
    name: "Pick-A-Part Recycled Auto Parts - Stafford",
    operator: "Pick-A-Part Recycled Auto Parts",
    address: "164 Norman Rd.",
    city: "Stafford",
    state: "VA",
    postalCode: "22554",
    phone: "540-659-6800",
    email: null,
    lat: 38.461178,
    lng: -77.363489,
    websiteUrl: CATALOG_URL,
    initialMinimumCount: 742,
  },
];

function verifyPickapartvaOwnerAndScope(
  cleanHtml: string,
  rawHtml: string,
  search: string,
  id: string,
  make: string,
): boolean {
  const plain = readUrgText(cleanHtml, { strict: false });

  const ownerTextOk =
    [
      "Search Our Vehicles",
      "U-Pull-It Inventory",
      "Pick-A-Part Recycled Auto Parts",
      "Vehicles listed in rows 700 - 799",
      "rows 1-99 are not U-Pick vehicles",
    ].every((v) => plain.includes(v)) &&
    YARDS.every((y) =>
      [y.address, y.city, y.postalCode, y.phone ?? ""].every((v) => plain.includes(v)),
    );

  if (!ownerTextOk) {
    throw new Error("Pick-A-Part VA active donor ownership or physical yard footer changed.");
  }

  verifyUrgFacilityScope(rawHtml, COMBINED_URG_ID, "all-vars", "Pick-A-Part VA");

  const locOptions = parseUrgSelectByClass(
    cleanHtml,
    "upullsimpleLocation",
    "Pick-A-Part VA",
    false,
  ).filter((o) => o.value !== null);

  const selectedLocs = locOptions.filter((o) => o.selected).map((o) => o.value);

  const scopeMatches =
    id === "ANY"
      ? selectedLocs.every((v) => v === "ANY")
      : selectedLocs.length === 1 && selectedLocs[0] === id;

  if (
    JSON.stringify(locOptions.map((o) => [o.value, o.label])) !==
      JSON.stringify([
        ["ANY", "ANY"],
        ["TT87", "Fredericksburg"],
        ["UU81", "Stafford"],
      ]) ||
    !scopeMatches
  ) {
    throw new Error("Pick-A-Part VA physical yard selector changed or narrowed scope.");
  }

  const narrowed = make !== "ANY" || id !== "ANY";

  if (narrowed) {
    const scripts = [...rawHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu)]
      .map((m) => m[1] ?? "")
      .join("\n");

    const setMakes = [...scripts.matchAll(/\bvar\s+setMake\s*=\s*"([^"]*)"/gu)].map((m) => m[1]);
    const urgIds = [...scripts.matchAll(/\bvar\s+urgID\s*=\s*"([^"]*)"/gu)].map((m) => m[1]);

    if (
      setMakes.length !== 1 ||
      setMakes[0] !== encodeMakePath(make) ||
      urgIds.length === 0 ||
      urgIds.some((u) => u !== id)
    ) {
      throw new Error(
        `Pick-A-Part VA narrowed search did not prove make "${make}" and yard "${id}".`,
      );
    }
  }

  const isEmpty = narrowed && plain.includes(URG_NO_RESULTS_NOTICE);

  if (!isEmpty) {
    verifyUrgSearchForm(
      cleanHtml,
      {
        action: `/inventory/${encodeMakePath(make)}/ANY/`,
        fields: [
          ["k", "1"],
          ["id", id],
          ["search", search],
        ],
        allowMultipleIdentical: true,
        strictEntities: false,
      },
      "Pick-A-Part VA",
    );
  }

  return isEmpty;
}

export const PICKAPARTVA_SOURCE = createUrgPaginatedCardsSource({
  source: "pickapartva",
  origin: ORIGIN,
  yards: YARDS,
  combinedUrgId: COMBINED_URG_ID,
  limitsPreset: "urg-3500ms",
  pageSize: 500,
  maxPages: MAX_PAGES,
  catalogPageUrl: (page) => `${ORIGIN}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=${page}`,
  parseCatalogPageUrl,
  encodeMakePath,
  makePattern: MAKE_PATTERN,
  makeGroup: (make) => MAKE_GROUPS.get(make) ?? [make],
  searchUrl: (date, id, make) =>
    `${ORIGIN}/inventory/${encodeMakePath(make)}/ANY/?k=1&id=${id}&search=${encodeURIComponent(date)}`,
  verifyOwnerAndScope: verifyPickapartvaOwnerAndScope,
  parseStock,
  parsePhoto,
  parseRow,
  isUsableText,
  fallbackMergedDetailsUrl: `${ORIGIN}/inventory/ANY/ANY/?k=1&id=ANY`,
});
