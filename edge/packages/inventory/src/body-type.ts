import { Schema } from "effect";
import { PublishedVehicle } from "./published-vehicle.ts";

/** The vehicle shapes we can draw. `crew` is a pickup whose VIN says it has a crew cab. */
export const BodyTypeName = Schema.Literals([
  "sedan",
  "coupe",
  "hatchback",
  "wagon",
  "convertible",
  "suv",
  "pickup",
  "crew",
  "van",
  "minivan",
  "box",
  "semi",
  "motorcycle",
]);

export type BodyType = typeof BodyTypeName.Type;

export interface BodyFacts {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  /** NHTSA's body class for the VIN, from inventory.vin_decode_cache. */
  readonly bodyClass: string | null | undefined;
}

/** Models NHTSA files under a different shape than the one people see. */
const corrections: readonly (readonly [RegExp, BodyType])[] = [
  [/^subaru outback\b/u, "wagon"],
  [
    /^(?:chrysler pt cruiser|chevrolet hhr|kia soul|kia rio ?5|scion xb|nissan cube|honda fit)\b/u,
    "hatchback",
  ],
  [
    /^(?:dodge|chrysler|plymouth|volkswagen) .*(?:caravan|voyager|town and country|routan)\b/u,
    "minivan",
  ],
  [
    /^(?:chevrolet (?:venture|uplander|astro)|gmc safari|pontiac montana|ford (?:windstar|freestar|aerostar)|mazda mpv)\b/u,
    "minivan",
  ],
];

/**
 * Where a VIN states a crew cab. Each rule agreed with NHTSA's cab type for every pickup pattern it
 * matched in a sample of 3,000 patterns (47,554 live pickups). Makes and years without a rule get
 * the standard pickup.
 */
const crewCabCodes: readonly {
  readonly makes: RegExp;
  readonly from: number;
  readonly to: number;
  /** Zero-based position in the VIN. */
  readonly at: number;
  readonly codes: string;
}[] = [
  { makes: /^(?:ford|lincoln)$/u, from: 1999, to: 2100, at: 4, codes: "W" },
  { makes: /^(?:chevrolet|gmc|cadillac)$/u, from: 1999, to: 2006, at: 6, codes: "3" },
  { makes: /^(?:chevrolet|gmc)$/u, from: 2014, to: 2021, at: 3, codes: "U" },
  { makes: /^nissan$/u, from: 2000, to: 2009, at: 6, codes: "79" },
  { makes: /^nissan$/u, from: 2010, to: 2100, at: 6, codes: "E" },
  { makes: /^(?:dodge|ram)$/u, from: 2012, to: 2020, at: 6, codes: "CKLMNPT" },
];

function hasCrewCab(facts: BodyFacts): boolean {
  const vin = facts.vin.trim().toUpperCase();
  const make = facts.make.trim().toLowerCase();

  // The pattern check rejects VINs that are short, malformed or from another model year.
  if (PublishedVehicle.pattern(vin, facts.year) === null) return false;

  return crewCabCodes.some(
    (rule) =>
      rule.makes.test(make) &&
      facts.year >= rule.from &&
      facts.year <= rule.to &&
      rule.codes.includes(vin.charAt(rule.at)),
  );
}

/** The shape of a car, or null when NHTSA has no class for it or names one we do not draw. */
function resolve(facts: BodyFacts): BodyType | null {
  const body = facts.bodyClass?.trim().toLowerCase() ?? "";

  if (!body) return null;

  if (/\bbus\b|cutaway|motor home|fire apparatus|limousine|stripped/u.test(body)) return null;

  if (/convertible|roadster/u.test(body)) return "convertible";

  if (!body.includes("cargo")) {
    const name = `${facts.make} ${facts.model}`.trim().toLowerCase();
    const corrected = corrections.find(([pattern]) => pattern.test(name));

    if (corrected) return corrected[1];
  }

  if (body.includes("motorcycle")) return "motorcycle";

  if (body === "truck-tractor") return "semi";

  if (/pickup|sport utility truck/u.test(body)) return hasCrewCab(facts) ? "crew" : "pickup";

  if (body.includes("minivan")) return "minivan";

  if (/\bvan\b/u.test(body)) return "van";

  if (/sport utility|crossover/u.test(body)) return "suv";

  if (body.includes("sedan")) return "sedan";

  if (body.includes("coupe")) return "coupe";

  if (body.includes("hatchback")) return "hatchback";

  if (body.includes("wagon")) return "wagon";

  return body === "truck" ? "box" : null;
}

export const BodyType = { resolve } as const;
