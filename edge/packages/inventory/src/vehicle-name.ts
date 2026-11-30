import { Slug } from "./slug.ts";

// Makes that providers abbreviate or spell short.
const MAKE_ALIASES = new Map(
  Object.entries({
    VW: "VOLKSWAGEN",
    MERCEDES: "MERCEDESBENZ",
    CHEVY: "CHEVROLET",
    FERRARY: "FERRARI",
    NISSIAN: "NISSAN",
    OLDMOBILE: "OLDSMOBILE",
    MITSIBISHI: "MITSUBISHI",
    PETERBUILT: "PETERBILT",
    CHEVROLETTE: "CHEVROLET",
    INFINITY: "INFINITI",
    DATSUNNISSAN: "NISSAN",
    NISSANDATSUN: "NISSAN",
    RANGEROVER: "LANDROVER",
    MINICOOPER: "MINI",
    AMERICANMOTORS: "AMC",
    RAMTRUCKS: "RAM",
    MBENZ: "MERCEDESBENZ",
    IC: "ICCORPORATION",
    ICBUS: "ICCORPORATION",
  }),
);

// Values providers put in the make field that aren't makes.
const NOT_MAKES = new Set(["", "OTHER", "MISC", "UNKNOWN", "YELLOW", "AM"]);

// These aliases correct a make field but remain meaningful model names.
const MODEL_MAKE_ALIASES = new Set(["RANGEROVER", "MINICOOPER"]);

// Exact catalog labels in Pratt, Allied, Midway, Northwest, TAP and Ario
// fixtures. Bare "1500 Pickup" and "Ram Pickup" cannot identify a model.
const PICKUP_MODELS = new Map(
  Object.entries({
    FORD: {
      F100: "F-100",
      F150: "F-150",
      F250: "F-250",
      F350: "F-350",
      F450: "F-450",
      F250SD: "F-250 Super Duty",
      F250SUPERDUTY: "F-250 Super Duty",
      F350SD: "F-350 Super Duty",
      F350SUPERDUTY: "F-350 Super Duty",
      F450SD: "F-450 Super Duty",
      F450SUPERDUTY: "F-450 Super Duty",
    },
    CHEVROLET: {
      SILVERADO1500: "Silverado 1500",
      SILVERADO2500: "Silverado 2500",
      SILVERADO3500: "Silverado 3500",
    },
    TOYOTA: { T100: "T100" },
  }).map(([make, models]) => [make, new Map(Object.entries(models))] as const),
);

/**
 * Identity for comparing names: what `Slug.from` keeps, without separators.
 * So "Town & Country" and "TOWN AND COUNTRY" match, as their URLs would.
 */
function key(value: string): string {
  return Slug.from(value).replace(/-/g, "").toUpperCase();
}

/**
 * The model as written, without a leading make ("BMW 328i" is "328i"), unless
 * only a number would remain ("MAZDA 3" stays as written).
 */
function modelName(make: string, model: string): string {
  const words = model.trim().split(/\s+/);
  let name = model.trim();
  const makeKey = VehicleName.makeKey(make);

  // Match whole tokens so multiword makes work without truncating Mazda3.
  for (let end = 1; end < words.length; end++) {
    const remainder = words.slice(end).join(" ");

    if (
      makeKey &&
      !MODEL_MAKE_ALIASES.has(key(words.slice(0, end).join(" "))) &&
      VehicleName.makeKey(words.slice(0, end).join(" ")) === makeKey &&
      /[A-Za-z]/.test(remainder)
    ) {
      name = remainder;
      break;
    }
  }

  const base = name.replace(/\s+pickup$/i, "");

  return PICKUP_MODELS.get(makeKey ?? "")?.get(key(base)) ?? name;
}

// Short words that are words, not codes, after another word ("SANTA FE",
// "TOWN CAR", "GRAND AM", "RAM VAN"). Leading, they could be initials ("AM
// General").
const SHORT_WORDS_AFTER = new Set(["FE", "CAR", "AM", "VAN", "BUS", "CAB"]);

// Short words that open a longer name ("EL CAMINO", "NEW YORKER"). Alone or
// last, "LE" and "SE" are trims, so only an opening word before another word
// softens.
const SHORT_WORDS_OPENING = new Set(["NEW", "EL", "LA", "DE", "RAM"]);

// "LE" also opens trims ("LE V6", "LE PREMIUM"), so it softens only before the
// model names it begins.
const LE_MODELS = /^(sabre|mans|baron)\b/i;

function titleCase(word: string): string {
  return word.charAt(0) + word.slice(1).toLowerCase();
}

/**
 * An all-caps name with its plain words title-cased ("CIVIC CRX" → "Civic
 * CRX", "F-250 SUPER DUTY" → "F-250 Super Duty", "SANTA FE" → "Santa Fe").
 * Other words of three letters or fewer, and anything with digits or
 * hyphens, keep their capitals, since those are usually initials, model
 * codes, or trims (BMW, GMC, CR-V, MAZDA3, LE).
 */
function softenCaps(name: string): string {
  if (name !== name.toUpperCase()) return name;

  return name
    .replace(/\b[A-Z]{4,}\b/g, titleCase)
    .replace(/(?<!\S)[A-Z]{2,3}(?!\S)/g, (word: string, offset: number, whole: string) => {
      const before = whole.slice(0, offset).trim();
      const after = whole.slice(offset + word.length).trim();

      if (word === "AND" && before && after) return "and";

      if (before && SHORT_WORDS_AFTER.has(word)) return titleCase(word);

      if (!before && after && SHORT_WORDS_OPENING.has(word)) return titleCase(word);

      if (!before && word === "LE" && LE_MODELS.test(after)) return titleCase(word);

      return word;
    });
}

const CANONICAL_NAMES = new Map(
  Object.entries({
    VOLKSWAGEN: "Volkswagen",
    MERCEDESBENZ: "Mercedes-Benz",
    CHEVROLET: "Chevrolet",
    FERRARI: "Ferrari",
    NISSAN: "Nissan",
    OLDSMOBILE: "Oldsmobile",
    MITSUBISHI: "Mitsubishi",
    PETERBILT: "Peterbilt",
    INFINITI: "Infiniti",
    LANDROVER: "Land Rover",
    MINI: "Mini",
    AMC: "AMC",
    RAM: "Ram",
    ICCORPORATION: "IC Corporation",
    // A historical truck manufacturer, not an alias for Volvo or GMC.
    VOLVOWHITEGMC: "Volvo White GMC",
  }),
);

export const VehicleName = {
  /**
   * The make's identity across spellings ("Vw" and "Volkswagen" share one),
   * or null for placeholders such as "Other".
   */
  makeKey(make: string): string | null {
    const base = key(make);

    if (NOT_MAKES.has(base)) return null;

    return MAKE_ALIASES.get(base) ?? base;
  },

  /** Canonical names for unambiguous make aliases, even without a long spelling. */
  makeName(make: string): string {
    return CANONICAL_NAMES.get(VehicleName.makeKey(make) ?? "") ?? VehicleName.display(make);
  },

  modelName,
  display: softenCaps,
} as const;
