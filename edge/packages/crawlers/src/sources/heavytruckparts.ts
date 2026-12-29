import {
  createHeavyTruckPartsSource,
  htpKey,
  htpStoreUrl,
  type HtpParsedRecord,
} from "../platforms/heavytruckparts.ts";

const SALVAGE_RE =
  /\b(?:salvage|parts (?:only|truck|vehicle)|for parts|dismantl\w*|wreck\w*|does not run|not running|no start|no compression|some of truck apart|missing fuel tank|needs injection pump|no transmission|can ?not be sold complete)\b/iu;

const RETAIL_DESC_RE =
  /\b(?:[\d,]+\s+miles|test drvn|runs (?:and drives|great|good)|ready to (?:work|haul|go)|fleet maintained|super nice)\b/iu;

const EQUIPMENT_MAKES = new Set([
  "ATTACHMENT",
  "DEERE",
  "JOHN DEERE",
  "HYSTER",
  "TCM",
  "GROVE",
  "SIMON",
  "YALE",
  "KOMATSU",
  "BOBCAT",
  "CASE",
  "CLARK",
  "GENIE",
  "JLG",
  "BLAW-KNOX",
  "EUCLID",
  "ROADTEC",
  "SULLAIR",
  "INGERSOL RAND",
]);

const MAKE_ALIASES = new Map<string, string>([
  ["WESTERN STAR TR", "Western Star"],
  ["WHITEGMC", "White GMC"],
  ["UD TRUCK", "UD"],
]);

function excludeHtpRecord(record: HtpParsedRecord, code: string): string | null {
  const identity = htpKey(`${record.make} ${record.model}`);
  const makeKey = htpKey(record.make);

  if (
    EQUIPMENT_MAKES.has(makeKey) ||
    ((makeKey === "CAT" || makeKey === "CATERPILLAR") &&
      !/^CT(?:660|680)$/u.test(htpKey(record.model))) ||
    /^(?:HEIL PNEUMATIC|TALBERT RGN|EPIC 6P|AVALON TAHOE|UNIVERSAL CAR CRUSHER)$/u.test(identity) ||
    /\b(?:TRAILER|GOLF CART|FORKLIFT|EXCAVATOR|BACKHOE|SKID STEER|ATTACHMENT|BOAT|WAVERUNNER|WHEEL LOADER|CAR CRUSHER|COMPRESSOR)\b/u.test(
      identity,
    ) ||
    /^NISSAN OPTIMUM/u.test(identity)
  ) {
    return "equipment-trailer-or-golf-cart";
  }

  if (/whole truck for resale/iu.test(`${record.url} ${record.description}`)) {
    return "retail-resale";
  }

  if (code === "american" && !SALVAGE_RE.test(record.description)) {
    return "unproven-salvage-unit";
  }

  if (
    ((record.price?.startsWith("$") ?? false) || RETAIL_DESC_RE.test(record.description)) &&
    !SALVAGE_RE.test(record.description)
  ) {
    return "retail-resale";
  }

  return null;
}

export const HEAVYTRUCKPARTS_SOURCE = createHeavyTruckPartsSource({
  source: "heavytruckparts",
  suppliers: [
    {
      code: "rydemore",
      label: "HTP rydemore",
      supplier: "4594927",
      store: "1",
      itemCategory: "Complete-Vehicle",
      title: "Complete Vehicle",
      location: "Sold by: Rydemore Heavy Duty Truck Parts Inc Location: FITCHBURG MA",
      attributes: "marketplace",
      maxStoreCount: 2_000,
      requireVinCheckDigit: true,
      maxYearMode: "fetched-plus-one",
      makeAliases: MAKE_ALIASES,
      excludeRecord: (r) => excludeHtpRecord(r, "rydemore"),
      storeClaims: [
        "Rydemore Heavy Duty Truck Parts Inc",
        "88 BENSON STREET",
        "FITCHBURG, MA 01420",
      ],
      yard: {
        name: "Rydemore Heavy Duty Truck Parts Inc",
        operator: "Rydemore Heavy Duty Truck Parts Inc",
        address: "88 BENSON STREET",
        city: "Fitchburg",
        state: "MA",
        postalCode: "01420",
        phone: "+19783421100",
        email: null,
        lat: 42.561581075475,
        lng: -71.77343412799,
        websiteUrl: htpStoreUrl({ supplier: "4594927", store: "1" }),
        minimum: 2,
      },
    },
    {
      code: "westside",
      label: "HTP westside",
      supplier: "7641244",
      store: "1",
      itemCategory: "Complete-Vehicle",
      title: "Complete Vehicle",
      location: "Sold by: West Side Truck Parts Location: OWENSBORO KY",
      attributes: "marketplace",
      maxStoreCount: 2_000,
      requireVinCheckDigit: true,
      maxYearMode: "fetched-plus-one",
      makeAliases: MAKE_ALIASES,
      excludeRecord: (r) => excludeHtpRecord(r, "westside"),
      storeClaims: ["West Side Truck Parts", "1120 Crabtree ave.", "OWENSBORO, KY 42301"],
      yard: {
        name: "West Side Truck Parts",
        operator: "West Side Truck Parts",
        address: "1120 Crabtree ave.",
        city: "Owensboro",
        state: "KY",
        postalCode: "42301",
        phone: "+18002320222",
        email: null,
        lat: 37.764039537182,
        lng: -87.13434411735,
        websiteUrl: htpStoreUrl({ supplier: "7641244", store: "1" }),
        minimum: 188,
      },
    },
    {
      code: "allcounty",
      label: "HTP allcounty",
      supplier: "7712369",
      store: "1",
      itemCategory: "Complete-Vehicle",
      title: "Complete Vehicle",
      location: "Sold by: All County Truck Parts Location: Chattanooga TN",
      attributes: "marketplace",
      maxStoreCount: 2_000,
      requireVinCheckDigit: true,
      maxYearMode: "fetched-plus-one",
      makeAliases: MAKE_ALIASES,
      excludeRecord: (r) => excludeHtpRecord(r, "allcounty"),
      storeClaims: ["All County Truck Parts", "1073 Hooker Rd", "Chattanooga, TN 37407"],
      yard: {
        name: "All County Truck Parts",
        operator: "All County Truck Parts",
        address: "1073 Hooker Rd",
        city: "Chattanooga",
        state: "TN",
        postalCode: "37407",
        phone: "+14232876057",
        email: null,
        lat: 34.989074339465,
        lng: -85.299454995885,
        websiteUrl: htpStoreUrl({ supplier: "7712369", store: "1" }),
        minimum: 13,
      },
    },
    {
      code: "crest",
      label: "HTP crest",
      supplier: "2251343",
      store: "1",
      itemCategory: "Complete-Vehicle",
      title: "Complete Vehicle",
      location: "Sold by: crest truck parts Location: CARTERSVILLE GA",
      attributes: "marketplace",
      maxStoreCount: 2_000,
      requireVinCheckDigit: true,
      maxYearMode: "fetched-plus-one",
      makeAliases: MAKE_ALIASES,
      excludeRecord: (r) => excludeHtpRecord(r, "crest"),
      storeClaims: ["crest truck parts", "640 Joe Frank Harris Parkway", "CARTERSVILLE, GA 30120"],
      yard: {
        name: "crest truck parts",
        operator: "crest truck parts",
        address: "640 Joe Frank Harris Parkway",
        city: "Cartersville",
        state: "GA",
        postalCode: "30120",
        phone: "+18004242065",
        email: null,
        lat: 34.1597749,
        lng: -84.7884408,
        websiteUrl: htpStoreUrl({ supplier: "2251343", store: "1" }),
        minimum: 72,
      },
    },
    {
      code: "american",
      label: "HTP american",
      supplier: "3857491",
      store: "1",
      itemCategory: "Vehicle-For-Sale",
      title: "Vehicle For Sale",
      location: "Sold by: American Truck Salvage Location: Phoenix AZ",
      attributes: "marketplace",
      maxStoreCount: 2_000,
      requireVinCheckDigit: true,
      maxYearMode: "fetched-plus-one",
      makeAliases: MAKE_ALIASES,
      excludeRecord: (r) => excludeHtpRecord(r, "american"),
      storeClaims: ["American Truck Salvage", "2850 West Broadway Road", "Phoenix, AZ 85041"],
      yard: {
        name: "American Truck Salvage",
        operator: "American Truck Salvage",
        address: "2850 West Broadway Road",
        city: "Phoenix",
        state: "AZ",
        postalCode: "85041",
        phone: "+16022682288",
        email: null,
        lat: 33.4067694,
        lng: -112.120089,
        websiteUrl: htpStoreUrl({ supplier: "3857491", store: "1" }),
        minimum: 1,
      },
    },
  ],
});
