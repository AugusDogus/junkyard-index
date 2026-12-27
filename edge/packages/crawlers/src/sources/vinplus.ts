import { YardService, type PhotoMirrorRequest } from "../engine/public.ts";
import {
  VINPLUS_API,
  VINPLUS_APP_ORIGIN,
  createVinplusApiOnlySource,
  stableYardSmartPhotoUrl,
  type VinplusApiPhotoPolicy,
} from "../platforms/vinplus.ts";

const CRUSH_6 = /^STK\d{6}$/u;
const CRUSH_5 = /^STK\d{5}$/u;
const YARDSMART = /^(?:X?PUP\d{1,12}|\d{12})$/u;

const STATE_NAMES = {
  GA: "Georgia",
  ID: "Idaho",
  IN: "Indiana",
  MI: "Michigan",
  TX: "Texas",
} as const;

function validateUsAutoSupplyPhoto(raw: string | null, stock: string): string | null {
  if (raw === null) return null;
  const expected = `https://usautosupplymi.com/inventory-photos/${stock}.jpg`;

  return raw.trim() === expected ? expected : null;
}

function resolveLubbockPhotoMirror(raw: string | null): PhotoMirrorRequest | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  const stableKey = stableYardSmartPhotoUrl(trimmed);

  return stableKey !== null ? { sourceUrl: trimmed, stableKey } : null;
}

const US_AUTO_PHOTO_POLICY: VinplusApiPhotoPolicy = {
  kind: "head-check",
  validateUrl: validateUsAutoSupplyPhoto,
};

const LUBBOCK_PHOTO_POLICY: VinplusApiPhotoPolicy = {
  kind: "mirror",
  resolveMirror: (raw) => resolveLubbockPhotoMirror(raw),
};

interface VinplusYardSpec {
  readonly code: string;
  readonly name: string;
  readonly operatorId: string;
  readonly slug: string;
  readonly vendorName: string;
  readonly address: string;
  readonly city: string;
  readonly state: keyof typeof STATE_NAMES;
  readonly postalCode: string;
  readonly lat: number;
  readonly lng: number;
  readonly minimum: number;
  readonly stockPattern: RegExp;
  readonly hiddenSearch?: boolean;
  readonly photoPolicy?: VinplusApiPhotoPolicy;
}

const YARDS: readonly VinplusYardSpec[] = [
  {
    code: "pocatello",
    name: "U Pull Auto Parts Pocatello",
    operatorId: "u_pull_auto_parts_pocatello",
    slug: "u-pull-auto-parts-pocatello",
    vendorName: "U Pull Auto Parts Pocatello",
    address: "9587 N Philbin Rd",
    city: "Pocatello",
    state: "ID",
    postalCode: "83202",
    lat: 42.89946637254,
    lng: -112.495800567155,
    minimum: 236,
    stockPattern: CRUSH_6,
    hiddenSearch: true,
  },
  {
    code: "ryans",
    name: "Ryan's Pick-A-Part",
    operatorId: "ryan_s_pick_a_part",
    slug: "ryans",
    vendorName: "Ryan's Pick-A-Part",
    address: "9309 Hubbell Street",
    city: "Detroit",
    state: "MI",
    postalCode: "48228",
    lat: 42.363251568324,
    lng: -83.187495433027,
    minimum: 468,
    stockPattern: CRUSH_6,
  },
  {
    code: "sterling-heights",
    name: "US Auto Supply of Sterling Heights",
    operatorId: "us_auto_supply",
    slug: "us-auto-supply",
    vendorName: "US Auto Supply",
    address: "7575 18 1/2 Mile Rd",
    city: "Sterling Heights",
    state: "MI",
    postalCode: "48314",
    lat: 42.601893504252,
    lng: -83.036124488316,
    minimum: 360,
    stockPattern: CRUSH_6,
    photoPolicy: US_AUTO_PHOTO_POLICY,
  },
  {
    code: "hinesville",
    name: "YourPart (SA Recycling)",
    operatorId: "yourpart",
    slug: "yourpart",
    vendorName: "YourPart",
    address: "6880 US Highway 84",
    city: "Hinesville",
    state: "GA",
    postalCode: "31313",
    lat: 31.76777246428,
    lng: -81.643658295697,
    minimum: 154,
    stockPattern: CRUSH_6,
  },
  {
    code: "killeen",
    name: "195 Used Auto Parts",
    operatorId: "195_used_auto_parts",
    slug: "195-used-auto-parts",
    vendorName: "195 Used Auto Parts",
    address: "12077 State Highway 195",
    city: "Killeen",
    state: "TX",
    postalCode: "76542",
    lat: 31.017893889633,
    lng: -97.753710608874,
    minimum: 519,
    stockPattern: CRUSH_5,
  },
  {
    code: "lubbock",
    name: "Pick Ur Part",
    operatorId: "pick_ur_part",
    slug: "pick-ur-part",
    vendorName: "Lubbock",
    address: "4125 E Slaton Rd",
    city: "Lubbock",
    state: "TX",
    postalCode: "79404",
    lat: 33.520132845259,
    lng: -101.780012462231,
    minimum: 361,
    stockPattern: YARDSMART,
    photoPolicy: LUBBOCK_PHOTO_POLICY,
  },
  {
    code: "indianapolis",
    name: "Indy U-Pull-It",
    operatorId: "indy_u_pull_it",
    slug: "indy-u-pull-it",
    vendorName: "Indy U-Pull-It",
    address: "940 W 16th St",
    city: "Indianapolis",
    state: "IN",
    postalCode: "46202",
    lat: 39.788722423552,
    lng: -86.175452072595,
    minimum: 400,
    stockPattern: CRUSH_6,
  },
];

export const VINPLUS_SOURCE = createVinplusApiOnlySource({
  source: "vinplus",
  baseUrl: VINPLUS_APP_ORIGIN,
  yards: YARDS.map((spec) => {
    const appUrl = `${VINPLUS_APP_ORIGIN}/parts/${spec.slug}`;

    return {
      operatorId: spec.operatorId,
      vendorName: spec.vendorName,
      stockPattern: spec.stockPattern,
      appUrl,
      configUrl: `${VINPLUS_API}/api/yard-info/${spec.operatorId}`,
      hiddenSearch: spec.hiddenSearch,
      photoPolicy: spec.photoPolicy,
      requireVinCheckDigit: true,
      yard: {
        code: spec.code,
        name: spec.name,
        operator: spec.name,
        address: spec.address,
        city: spec.city,
        state: spec.state,
        stateName: STATE_NAMES[spec.state],
        postalCode: spec.postalCode,
        phone: null,
        email: null,
        lat: spec.lat,
        lng: spec.lng,
        websiteUrl: appUrl,
        service: YardService.resolve("vinplus", spec.code),
        initialMinimumCount: spec.minimum,
      },
    };
  }),
});
