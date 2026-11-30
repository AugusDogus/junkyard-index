const CHESTERFIELD_ORIGIN = "https://chesterfieldauto.com";
export const CHESTERFIELD_INVENTORY_URL = CHESTERFIELD_ORIGIN + "/search-our-inventory-by-location";

// Official form-footer addresses and business pins, verified 2026-11-11.
// The native yard label is the source location identifier, not a guessed ID.
export const CHESTERFIELD_YARDS = {
  Richmond: {
    source: "chesterfield",
    code: "Richmond",
    name: "Chesterfield Auto Parts Richmond",
    operator: "Chesterfield Auto Parts",
    address: "5111 Old Midlothian Tpke",
    city: "Richmond",
    state: "VA",
    postalCode: "23224",
    phone: "+18042335481",
    email: null,
    websiteUrl: CHESTERFIELD_ORIGIN,
    lat: 37.5070309,
    lng: -77.4922793,
  },
  "Fort Lee": {
    source: "chesterfield",
    code: "Fort Lee",
    name: "Chesterfield Auto Parts Fort Lee",
    operator: "Chesterfield Auto Parts",
    address: "4855 Puddledock Rd",
    city: "Prince George",
    state: "VA",
    postalCode: "23875",
    phone: "+18047329253",
    email: null,
    websiteUrl: CHESTERFIELD_ORIGIN,
    lat: 37.2468736,
    lng: -77.3669944,
  },
  Southside: {
    source: "chesterfield",
    code: "Southside",
    name: "Chesterfield Auto Parts Southside",
    operator: "Chesterfield Auto Parts",
    address: "12910 Genito Rd",
    city: "Midlothian",
    state: "VA",
    postalCode: "23112",
    phone: "+18047440716",
    email: null,
    websiteUrl: CHESTERFIELD_ORIGIN,
    lat: 37.4510689,
    lng: -77.6318571,
  },
} as const;
