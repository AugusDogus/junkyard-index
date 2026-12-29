import { createHeavyTruckPartsSource, htpKey } from "../platforms/heavytruckparts.ts";

const VERIFIED_MISMATCH_VIN = "3C63RRGL9LG210160";

export const CSTRUCK_SOURCE = createHeavyTruckPartsSource({
  source: "cstruck",
  suppliers: [
    {
      code: "pukwana",
      label: "C&S",
      supplier: "7131988",
      store: "1",
      itemCategory: "Vehicle-For-Sale",
      title: "Vehicle For Sale",
      // The native card double-escapes the ampersand. Do not relax owner matching.
      location: "Sold by: C&amp;S Truck Sales Location: Pukwana SD",
      attributes: "vehicle-specs",
      maxStoreCount: 375,
      requireVinCheckDigit: true,
      maxYearMode: "2100",
      storeClaims: ["C&S Truck Sales", "605-894-4100", "24988 350th Ave", "Pukwana, SD 57370 USA"],
      validateCard(record) {
        if (
          record.description !== "CAB & CHASSIS" &&
          !(record.make === "TRAILER" && record.description === "FLATBED")
        ) {
          return `C&S native donor description changed for item ${record.id}.`;
        }

        return null;
      },
      rejectRecord(record, canonicalVin) {
        if (canonicalVin === VERIFIED_MISMATCH_VIN) return "verified-native-VIN-mismatch";

        if (htpKey(record.make) === "TRAILER") return "required-vehicle-identity";

        return null;
      },
      yard: {
        name: "C&S Truck Sales & Salvage",
        operator: "C & S Truck Sales, LLC",
        address: "24988 350th Ave",
        city: "Pukwana",
        state: "SD",
        postalCode: "57370",
        phone: "605-894-4100",
        email: null,
        lat: 43.760066942433,
        lng: -99.182783487055,
        websiteUrl: "https://candstrucksales.com/",
        minimum: 19,
      },
    },
  ],
});
