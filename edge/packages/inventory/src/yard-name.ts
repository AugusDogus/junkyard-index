import { Region } from "./region.ts";

type YardNameInput = {
  source: string;
  name: string;
  city: string;
  operator?: string | null;
  inventoryUrl?: string | null;
};

// Preserve established spellings after casing unformatted source names.
const BRANDS = new Map(
  Object.entries({
    lkq: "LKQ",
    usa: "USA",
    llc: "LLC",
    gmc: "GMC",
    byot: "BYOT",
    "pick-n-pull": "PICK-n-PULL",
    "pull-a-part": "Pull-A-Part",
    "u-pull-&-pay": "U-Pull-&-Pay",
    // Initials that casing turned into words.
    cfc: "CFC",
    jdm: "JDM",
    rtp: "RTP",
    nwa: "NWA",
    mst: "MST",
    oem: "OEM",
    sw: "SW",
    nw: "NW",
    nc: "NC",
  }),
);

function display(name: string): string {
  const words = name.trim().split(/\s+/);

  return words
    .map((word, index) => {
      const brand = BRANDS.get(word.toLowerCase());

      if (brand) return brand;

      // Initials joined by "&", such as S&W or K&R.
      if (/^[a-z]&[a-z]$/i.test(word)) return word.toUpperCase();

      // A state or province after a comma: "Lexington, KY".
      if (
        index === words.length - 1 &&
        words[index - 1]?.endsWith(",") &&
        /^[a-z]{2}$/i.test(word) &&
        Region.fromAbbr(word)
      )
        return word.toUpperCase();

      // Keep deliberate mixed-case branding, such as AutoZone or eBay.
      if (word !== word.toUpperCase() && word !== word.toLowerCase()) return word;

      return word.toLowerCase().replace(/(^|[-/])[a-z]/g, (letter) => letter.toUpperCase());
    })
    .join(" ");
}

/**
 * Initials from the operator's own spelling ("NWA U-Pull-It"), which yard
 * names lose when an all-caps source is cased ("Nwa U-Pull-It").
 */
function withOperatorInitials(name: string, operator: string): string {
  // An all-caps operator says nothing about which words are initials.
  if (operator === operator.toUpperCase()) return name;
  const initials = new Map<string, string>();

  for (const word of operator.split(/\s+/)) {
    if (/[A-Z]/.test(word) && word === word.toUpperCase()) initials.set(word.toLowerCase(), word);
  }

  return name
    .split(" ")
    .map((word) => initials.get(word.toLowerCase()) ?? word)
    .join(" ");
}

const PULL_APART_BRANDS = new Map([
  ["www.upullandpay.com", "U-Pull-&-Pay"],
  ["www.pullapart.com", "Pull-A-Part"],
]);

function resolve({ source, name: rawName, city, operator, inventoryUrl }: YardNameInput): string {
  const name = operator ? withOperatorInitials(display(rawName), operator) : display(rawName);

  if (source === "pyp") {
    return /pick your part/i.test(name) ? name : `LKQ Pick Your Part - ${name}`;
  }

  if (operator && name.trim().toLowerCase() === city.trim().toLowerCase())
    return `${operator} - ${name}`;

  if (source === "pullapart" && !/pull[\s-]*a[\s-]*part|u[\s-]*pull/i.test(name)) {
    const host = inventoryUrl ? URL.parse(inventoryUrl)?.hostname : null;

    const brand = operator ?? PULL_APART_BRANDS.get(host ?? "") ?? "Pull-A-Part / U-Pull-&-Pay";

    return `${brand} - ${name}`;
  }

  return name;
}

export const YardName = {
  resolve,
  headline(name: string, operator: string | null): string {
    const [brand, ...location] = name.split(" - ");

    if (
      !operator ||
      !brand ||
      location.length === 0 ||
      operator.toLowerCase() === brand.toLowerCase() ||
      !operator.toLowerCase().endsWith(brand.toLowerCase())
    ) {
      return name;
    }

    return [operator, ...location].join(" - ");
  },
} as const;
