import { createTruckPartsInventorySource, tpiLooseText } from "../platforms/truckpartsinventory.ts";

const ORIGIN = "https://rivervalleytruckparts.com";
const MISSING_RE = /^(?:n\/?a|unknown|other|not available|-)?$/iu;

function verifyOwnership(html: string): string | null {
  return tpiLooseText(html).includes("River Valley Truck Parts")
    ? null
    : "River Valley Truck Parts is no longer named; verify ownership before retrying.";
}

export const RIVERVALLEY_SOURCE = createTruckPartsInventorySource({
  source: "rivervalley",
  label: "River Valley",
  baseUrl: ORIGIN,
  listPath: "/new-arrivals/",
  detailPath: "/truck-description/",
  photoAccount: "24174",
  filterMode: "salvage-only",
  requireDetailControl: true,
  detailHeadingContainerClass: "desc-title",
  verifyOwnership,
  contactFields: ["address", "postalCode", "phone"],
  normalizeStock: (raw) => (raw !== null && !MISSING_RE.test(raw.trim()) ? raw : null),
  normalizeEngine: (raw) => (raw !== null && !MISSING_RE.test(raw.trim()) ? raw : null),
  isMissingMakeOrModel: (value) => MISSING_RE.test(value.trim()),
  yard: {
    code: "kankakee",
    name: "River Valley Truck Parts",
    operator: "River Valley Truck Parts",
    address: "288 W South Tec Drive",
    city: "Kankakee",
    state: "IL",
    postalCode: "60901",
    phone: "815-936-0406",
    email: null,
    lat: 41.0852855,
    lng: -87.8751744,
    websiteUrl: `${ORIGIN}/new-arrivals/?f-condition=nw`,
    minimum: 517,
  },
});
