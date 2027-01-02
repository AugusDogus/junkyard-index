import { createTruckPartsInventorySource, tpiText } from "../platforms/truckpartsinventory.ts";

const ORIGIN = "https://rmmdtp.com";
const RMMDTP_DOCUMENT_LIMIT = 2 * 1024 * 1024;

function isMissingValue(value: string): boolean {
  return (
    /^(?:|other|unknown|none|null|undefined|na|notavailable|0+)$/u.test(
      value.toLowerCase().replace(/[\s/_.-]+/gu, ""),
    ) || !/[A-Z0-9]/iu.test(value)
  );
}

function verifyOwnership(html: string): string | null {
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(html)?.[1] ?? "";

  return tpiText(title).includes("Rocky Mountain Medium Duty Truck Parts")
    ? null
    : "Native page lost its qualified Corinne operator identity.";
}

export const RMMDTP_SOURCE = createTruckPartsInventorySource({
  source: "rmmdtp",
  label: "RMMDTP",
  baseUrl: ORIGIN,
  listPath: "/trucks/",
  detailPath: "/truck-description/",
  photoAccount: "372",
  filterMode: "unfiltered-all",
  userAgentProfile: "bot",
  pacingProfile: "end-to-start-1600ms",
  maxDocumentBytes: RMMDTP_DOCUMENT_LIMIT,
  requireDetailControl: false,
  requireTitleYmmMatch: true,
  rejectPlaceholderPhotoNames: true,
  verifyOwnership,
  contactFields: ["address", "phone"],
  normalizeStock: (raw) =>
    raw !== null && !isMissingValue(raw) && /^[A-Z0-9][A-Z0-9 ./-]{0,49}$/iu.test(raw) ? raw : null,
  normalizeEngine: (raw) =>
    raw !== null && raw.length <= 500 && !isMissingValue(raw) ? raw : null,
  isMissingMakeOrModel: isMissingValue,
  yard: {
    code: "corinne",
    name: "Rocky Mountain Medium Duty Truck Parts",
    operator: "Rocky Mountain Medium Duty Truck Parts",
    address: "2715 North Mule Ranch Circle",
    city: "Corinne",
    state: "UT",
    postalCode: "84307",
    phone: "801-781-1015",
    email: "nelsonstruckparts@gmail.com",
    lat: 41.5556051,
    lng: -112.12348,
    websiteUrl: `${ORIGIN}/`,
    minimum: 34,
  },
});
