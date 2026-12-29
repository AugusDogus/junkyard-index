import {
  createTruckPartsInventorySource,
  tpiAttr,
  tpiLooseText,
} from "../platforms/truckpartsinventory.ts";

const ORIGIN = "https://white-bradstreet.com";
const MISSING_RE = /^(?:n\/?a|unknown|other|not available|-)?$/iu;

function verifyOwnership(html: string): string | null {
  let hasAddress = false;
  let hasPhone = false;

  for (const match of html.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)) {
    const href = tpiAttr(match[1] ?? "", "href");

    if (
      href === "https://maps.app.goo.gl/Ufxo1ycqWZjpHmtX8" &&
      tpiLooseText(match[2] ?? "").includes("1020 Weeks Mills Rd, Augusta, ME 04330, United States")
    ) {
      hasAddress = true;
    }

    if (href !== null && href.replace(/[\s-]/gu, "") === "tel:2076222622") {
      hasPhone = true;
    }
  }

  if (!hasAddress || !hasPhone) {
    return "White & Bradstreet physical yard address, native map link or phone changed; verify ownership before retrying.";
  }

  return null;
}

export const WHITEBRADSTREET_SOURCE = createTruckPartsInventorySource({
  source: "whitebradstreet",
  label: "White & Bradstreet",
  baseUrl: ORIGIN,
  listPath: "/trucks/",
  detailPath: "/truck-description/",
  photoAccount: "28272",
  filterMode: "salvage-only",
  pacingProfile: "end-to-start-4s",
  requireDetailControl: true,
  verifyOwnership,
  normalizeStock: (raw) => raw?.trim() || null,
  normalizeEngine: (raw) => raw?.trim() || null,
  isMissingMakeOrModel: (value) => MISSING_RE.test(value.trim()),
  yard: {
    code: "augusta",
    name: "White & Bradstreet",
    operator: "White & Bradstreet",
    address: "1020 Weeks Mills Rd",
    city: "Augusta",
    state: "ME",
    postalCode: "04330",
    phone: "207-622-2622",
    email: null,
    lat: 44.3404252,
    lng: -69.659884,
    websiteUrl: `${ORIGIN}/trucks/?f-condition=nw`,
    minimum: 127,
  },
});
