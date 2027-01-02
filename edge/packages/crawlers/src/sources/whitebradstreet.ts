import { createTruckPartsInventorySource, tpiLooseText } from "../platforms/truckpartsinventory.ts";

const ORIGIN = "https://white-bradstreet.com";
const MISSING_RE = /^(?:n\/?a|unknown|other|not available|-)?$/iu;

function verifyOwnership(html: string): string | null {
  return tpiLooseText(html).includes("White & Bradstreet")
    ? null
    : "White & Bradstreet is no longer named; verify ownership before retrying.";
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
  contactFields: ["address", "postalCode", "phone", "mapUrl"],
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
    mapUrl: "https://maps.app.goo.gl/Ufxo1ycqWZjpHmtX8",
    lat: 44.3404252,
    lng: -69.659884,
    websiteUrl: `${ORIGIN}/trucks/?f-condition=nw`,
    minimum: 127,
  },
});
