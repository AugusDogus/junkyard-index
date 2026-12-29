import {
  createHeavyTruckPartsSource,
  htpAnchors,
  htpDocument,
  htpHtmlAttribute,
  htpHtmlDiagnostics,
  htpKey,
  htpStoreUrl,
  htpText,
} from "../platforms/heavytruckparts.ts";

const DUTCHERS_STORE = htpStoreUrl({ supplier: "3987345", store: "1" });
const DUTCHERS_SCOPE_URL = "https://dutchersinc.com/fresh-heavy-duty-parts-vehicles/";

const SCOPE_ASSERTION =
  "Fresh Heavy Duty vehicles purchased for Parts. Contact us with your needs or wants";

function verifyDutchersScope(raw: string): string | null {
  const html = htpDocument(raw);
  const headings: string[] = [];

  for (const m of html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/giu)) {
    headings.push(htpText(m[1] ?? ""));
  }

  const hasStoreLink = htpAnchors(html).some(
    (a) => a.href === DUTCHERS_STORE && a.text === "Search for Heavy Truck Parts",
  );

  if (
    !headings.includes(SCOPE_ASSERTION) ||
    !hasStoreLink ||
    !htpText(html).includes("Dutcher's Inc. Automotive & Heavy Truck Parts") ||
    !html.includes("4495 Cramer Road, Morrisville, NY 13408")
  ) {
    return `Dutcher native purchased-for-parts assertion, operator address or directly published store changed (${htpHtmlDiagnostics(raw)}).`;
  }

  const titles: string[] = [];

  for (const match of html.matchAll(/<h2\b[^>]*>/giu)) {
    const value = htpHtmlAttribute(match[0], "data-title");

    if (value !== null) titles.push(htpText(value));
  }

  const retail = titles.filter((t) => /FOR SALE/iu.test(t));
  const rebuild = titles.filter((t) => /rebuild/iu.test(t));

  if (
    retail.length !== 1 ||
    !retail[0]?.startsWith("FOR SALE. $95,000 2020 Freightliner M2 106 4X4,") ||
    rebuild.length !== 1 ||
    !rebuild[0]?.startsWith("2024 Cat 306 with only 165 hours time for a rebuild runs and drives")
  ) {
    return "Dutcher explicit retail/rebuildable scope changed; review native identifiers before emission.";
  }

  return null;
}

export const DUTCHERS_SOURCE = createHeavyTruckPartsSource({
  source: "dutchers",
  suppliers: [
    {
      code: "morrisville-heavy",
      label: "Dutcher",
      supplier: "3987345",
      store: "1",
      itemCategory: "Complete-Vehicle",
      title: "Complete Vehicle",
      location: "Sold by: Dutchers Inc Heavy Truck Div NY Location: MORRISVILLE NY",
      attributes: "vin-only",
      maxStoreCount: 2_000,
      requireVinCheckDigit: false,
      maxYearMode: "2100",
      ownerGuard: {
        url: DUTCHERS_SCOPE_URL,
        verify: verifyDutchersScope,
      },
      storeClaims: [
        "Dutchers Inc Heavy Truck Div NY",
        "4495 Cramer rd",
        "MORRISVILLE, NY 13408",
        "315-684-9212",
        "dedicated to our heavy truck parts division",
      ],
      rejectRecord(record) {
        const retailOverlap =
          record.year === "2020" &&
          htpKey(record.make) === "FREIGHTLINER" &&
          /^M2 106(?: |$)/u.test(htpKey(record.model));

        const rebuildOverlap =
          record.year === "2024" &&
          htpKey(record.make) === "CAT" &&
          /^306(?: |$)/u.test(htpKey(record.model));

        return retailOverlap || rebuildOverlap ? "unresolved-native-scope" : null;
      },
      yard: {
        name: "Dutcher's Inc Heavy Truck Division",
        operator: "Dutcher's Inc.",
        address: "4495 Cramer Road",
        city: "Morrisville",
        state: "NY",
        postalCode: "13408",
        phone: "315-684-9212",
        email: null,
        lat: 42.925718104003,
        lng: -75.631415836247,
        websiteUrl: DUTCHERS_SCOPE_URL,
        minimum: 193,
      },
    },
  ],
});
