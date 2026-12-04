export const FENIX_ORIGIN = "https://fenixupull.com";

export const FENIX_YARD_CODES = ["elmira", "binghamton", "east-syracuse", "moultrie"] as const;

export type FenixYardCode = (typeof FENIX_YARD_CODES)[number];

// Addresses and coordinates match the ordinary Fenix yard roster.
export const FENIX_YARDS = {
  elmira: {
    source: "fenix",
    code: "elmira",
    name: "Fenix U-Pull Elmira",
    operator: "Fenix U-Pull",
    address: "1592 Sears Road",
    city: "Elmira",
    state: "NY",
    postalCode: "14903",
    phone: "+16077393851",
    email: "info@fenixupull.com",
    websiteUrl: FENIX_ORIGIN + "/elmira-ny?setLocation=elmira-ny",
    lat: 42.156052,
    lng: -76.8627312,
  },
  binghamton: {
    source: "fenix",
    code: "binghamton",
    name: "Fenix U-Pull Binghamton",
    operator: "Fenix U-Pull",
    address: "230 Colesville Rd",
    city: "Binghamton",
    state: "NY",
    postalCode: "13904",
    phone: "+16077751900",
    email: "info@fenixupull.com",
    websiteUrl: FENIX_ORIGIN + "/binghamton-ny?setLocation=binghamton-ny",
    lat: 42.1094648,
    lng: -75.8217977,
  },
  "east-syracuse": {
    source: "fenix",
    code: "east-syracuse",
    name: "Fenix U-Pull East Syracuse",
    operator: "Fenix U-Pull",
    address: "7030 Myers Road",
    city: "East Syracuse",
    state: "NY",
    postalCode: "13057",
    phone: "+13156567533",
    email: "info@fenixupull.com",
    websiteUrl: FENIX_ORIGIN + "/east-syracuse-ny?setLocation=east-syracuse-ny",
    lat: 43.094055,
    lng: -76.037907,
  },
  moultrie: {
    source: "fenix",
    code: "moultrie",
    name: "Fenix U-Pull Moultrie",
    operator: "Fenix U-Pull",
    address: "232 Industrial Road",
    city: "Moultrie",
    state: "GA",
    postalCode: "31768",
    phone: "+12299851052",
    email: "info@fenixupull.com",
    websiteUrl: FENIX_ORIGIN + "/moultrie-ga?setLocation=moultrie-ga",
    // Census matches the native street address with ZIP 31788, not native 31768.
    // Exact street-range interpolation, 298-200 Industrial Rd, not a rooftop.
    lat: 31.186237400954,
    lng: -83.734815292513,
  },
} as const;
