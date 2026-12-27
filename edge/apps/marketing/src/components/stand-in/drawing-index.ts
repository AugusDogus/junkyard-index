import type { BodyType } from "@junkyard-index/inventory/search-card";
import type { DrawingId } from "./drawing-id.ts";

/**
 * Which cars a drawing is for: lowercase model name, first and last model year, body. `twin` names
 * another make's drawing, for the same car sold under a second badge.
 */
type Rule = readonly [
  model: RegExp,
  first: number,
  last: number,
  body: BodyType,
  twin?: `${string}_${string}`,
];

/**
 * Every model drawing we have, without the drawings themselves, so the Worker that picks them stays
 * small. `models/<make>.ts` holds one drawing per entry here.
 */
export const drawingIndex = {
  chevrolet: {
    "tahoe-2007": [/^tahoe\b/u, 2007, 2014, "suv"],
    "malibu-2013": [/^malibu\b/u, 2013, 2015, "sedan"],
    "silverado-hd-2007": [/^silverado [23]500/u, 2007, 2013, "pickup", "chevrolet_silverado-2007"],
    "silverado-hd-1999": [/^silverado [23]500/u, 1999, 2006, "pickup", "chevrolet_silverado-1999"],
    "s10-1994": [/^s-?10(?: pickup)?$/u, 1994, 2004, "pickup"],
    "impala-2000": [/^impala\b/u, 2000, 2005, "sedan"],
    "cobalt-2005": [/^cobalt\b/u, 2005, 2010, "sedan"],
    "suburban-2000": [/^suburban(?: 1500| 2500)?$/u, 2000, 2006, "suv"],
    "traverse-2009": [/^traverse\b/u, 2009, 2017, "suv"],
    "tahoe-2000": [/^tahoe\b/u, 2000, 2006, "suv"],
    "silverado-2007": [/^silverado 1500\b/u, 2007, 2013, "pickup"],
    "malibu-2008": [/^malibu\b/u, 2008, 2012, "sedan"],
    "trailblazer-2002": [/^trail ?blazer\b/u, 2002, 2009, "suv"],
    "cruze-2011": [/^cruze\b/u, 2011, 2016, "sedan"],
    "silverado-1999": [/^silverado 1500\b/u, 1999, 2006, "pickup"],
    "equinox-2010": [/^equinox\b/u, 2010, 2017, "suv"],
    "impala-2006": [/^impala\b/u, 2006, 2013, "sedan"],
  },
  chrysler: {
    "town-country-1996": [/^town and country\b/u, 1996, 2000, "minivan", "dodge_caravan-1996"],
    "pt-cruiser-2001": [/^pt cruiser\b/u, 2001, 2010, "hatchback"],
    "town-country-2001": [/^town and country\b/u, 2001, 2007, "minivan"],
    "town-country-2008": [/^town and country\b/u, 2008, 2016, "minivan"],
    "200-2015": [/^200\b/u, 2015, 2017, "sedan"],
  },
  dodge: {
    "durango-1998": [/^durango\b/u, 1998, 2003, "suv"],
    "caravan-2008": [
      /^(?:caravan\/grand caravan|grand caravan|caravan)\b/u,
      2008,
      2020,
      "minivan",
      "chrysler_town-country-2008",
    ],
    "caravan-2001": [
      /^(?:caravan\/grand caravan|grand caravan|caravan)\b/u,
      2001,
      2007,
      "minivan",
      "chrysler_town-country-2001",
    ],
    "dakota-1997": [/^dakota\b/u, 1997, 2004, "pickup"],
    "journey-2009": [/^journey\b/u, 2009, 2020, "suv"],
    "ram-1994": [/^ram ?(?:pickup|1500|2500|3500)?$/u, 1994, 2001, "pickup"],
    "caliber-2007": [/^caliber\b/u, 2007, 2012, "hatchback"],
    "caravan-1996": [/^(?:caravan\/grand caravan|grand caravan|caravan)\b/u, 1996, 2000, "minivan"],
    "avenger-2008": [/^avenger\b/u, 2008, 2014, "sedan"],
    "durango-2004": [/^durango\b/u, 2004, 2009, "suv"],
    "nitro-2007": [/^nitro\b/u, 2007, 2012, "suv"],
    "ram-2002": [/^ram ?(?:pickup|1500|2500|3500)?$/u, 2002, 2008, "pickup"],
    "caravan-1984": [/^(?:caravan\/grand caravan|grand caravan|caravan)\b/u, 1984, 1990, "minivan"],
  },
  ford: {
    "f350-1999": [/^f-?(?:250|350)(?: super duty)?$/u, 1999, 2007, "pickup"],
    "focus-2000": [/^focus\b/u, 2000, 2007, "sedan"],
    "explorer-1995": [/^explorer$/u, 1995, 2001, "suv"],
    "edge-2007": [/^edge\b/u, 2007, 2014, "suv"],
    "ranger-1998": [/^ranger\b/u, 1998, 2011, "pickup"],
    "fusion-2013": [/^fusion\b/u, 2013, 2020, "sedan"],
    "escape-2001": [/^escape\b/u, 2001, 2007, "suv"],
    "taurus-2000": [/^taurus\b/u, 2000, 2007, "sedan"],
    "f150-2004": [/^f-?150\b/u, 2004, 2008, "pickup"],
    "fusion-2006": [/^fusion\b/u, 2006, 2012, "sedan"],
    "f150-1997": [/^f-?150\b/u, 1997, 2003, "pickup"],
    "f150-2009": [/^f-?150\b/u, 2009, 2014, "crew"],
    "mustang-2005": [/^mustang\b/u, 2005, 2009, "coupe"],
    "explorer-2002": [/^explorer$/u, 2002, 2005, "suv"],
    "escape-2008": [/^escape\b/u, 2008, 2012, "suv"],
    "taurus-2010": [/^taurus\b/u, 2010, 2019, "sedan"],
    "focus-2008": [/^focus\b/u, 2008, 2011, "sedan"],
    "explorer-2011": [/^explorer$/u, 2011, 2019, "suv"],
    "escape-2013": [/^escape\b/u, 2013, 2019, "suv"],
    "explorer-2006": [/^explorer$/u, 2006, 2010, "suv"],
    "sport-trac-2001": [/^explorer sport trac\b/u, 2001, 2005, "pickup"],
  },
  honda: {
    "civic-2001": [/^civic\b/u, 2001, 2005, "sedan"],
    "pilot-2003": [/^pilot\b/u, 2003, 2008, "suv"],
    "accord-2008": [/^accord\b/u, 2008, 2012, "sedan"],
    "accord-1998": [/^accord\b/u, 1998, 2002, "sedan"],
    "odyssey-2005": [/^odyssey\b/u, 2005, 2010, "minivan"],
    "accord-2003": [/^accord\b/u, 2003, 2007, "sedan"],
    "civic-2006": [/^civic\b/u, 2006, 2011, "sedan"],
  },
  jeep: {
    "liberty-2002": [/^liberty\b/u, 2002, 2007, "suv"],
    "grand-cherokee-1999": [/^grand cherokee\b/u, 1999, 2004, "suv"],
    "patriot-2007": [/^patriot\b/u, 2007, 2017, "suv"],
  },
  nissan: {
    "sentra-2007": [/^sentra\b/u, 2007, 2012, "sedan"],
    "altima-2002": [/^altima\b/u, 2002, 2006, "sedan"],
    "sentra-2013": [/^sentra\b/u, 2013, 2019, "sedan"],
    "rogue-2008": [/^rogue\b/u, 2008, 2013, "suv"],
    "altima-2013": [/^altima\b/u, 2013, 2018, "sedan"],
    "altima-2007": [/^altima\b/u, 2007, 2012, "sedan"],
  },
  toyota: {
    "corolla-2003": [/^corolla\b/u, 2003, 2008, "sedan"],
    "camry-1997": [/^camry\b/u, 1997, 2001, "sedan"],
    "camry-2002": [/^camry\b/u, 2002, 2006, "sedan"],
    "camry-2007": [/^camry\b/u, 2007, 2011, "sedan"],
  },
  volkswagen: {
    "jetta-2011": [/^jetta\b/u, 2011, 2018, "sedan"],
    "jetta-2005": [/^jetta\b/u, 2005, 2010, "sedan"],
  },
  hyundai: {
    "sonata-2006": [/^sonata\b/u, 2006, 2010, "sedan"],
    "elantra-2011": [/^elantra\b/u, 2011, 2016, "sedan"],
    "sonata-2011": [/^sonata\b/u, 2011, 2014, "sedan"],
  },
  gmc: {
    "yukon-2000": [/^yukon$/u, 2000, 2006, "suv"],
    "sierra-1999": [/^sierra [123]500/u, 1999, 2006, "pickup"],
    "acadia-2007": [/^acadia\b/u, 2007, 2016, "suv"],
  },
  pontiac: {
    "g6-2005": [/^g6\b/u, 2005, 2010, "sedan"],
  },
  plymouth: {
    "voyager-1996": [/voyager\b/u, 1996, 2000, "minivan", "dodge_caravan-1996"],
  },
  mercury: {
    "grand-marquis-1998": [/^grand marquis\b/u, 1998, 2011, "sedan"],
    "mountaineer-2006": [/^mountaineer\b/u, 2006, 2010, "suv", "ford_explorer-2006"],
    "mountaineer-2002": [/^mountaineer\b/u, 2002, 2005, "suv", "ford_explorer-2002"],
    "milan-2006": [/^milan\b/u, 2006, 2011, "sedan", "ford_fusion-2006"],
    "mariner-2008": [/^mariner\b/u, 2008, 2011, "suv", "ford_escape-2008"],
    "mariner-2005": [/^mariner\b/u, 2005, 2007, "suv", "ford_escape-2001"],
  },
  mazda: {
    "tribute-2001": [/^tribute\b/u, 2001, 2006, "suv", "ford_escape-2001"],
  },
  ram: {
    "1500-2002": [/^1500\b/u, 2002, 2008, "pickup", "dodge_ram-2002"],
  },
  kia: {
    "optima-2011": [/^optima\b/u, 2011, 2015, "sedan"],
  },
  buick: {
    "lesabre-2000": [/^lesabre\b/u, 2000, 2005, "sedan"],
  },
} as const satisfies Readonly<Record<string, Readonly<Record<string, Rule>>>>;

const makes = new Map<string, Readonly<Record<string, Rule>>>(Object.entries(drawingIndex));

export interface DrawnCar {
  readonly make: string;
  readonly model: string;
  readonly year: number;
  readonly body: BodyType | null;
}

/** The closest drawing we have: this model and generation, else its body type, else the cover. */
export function drawingFor(car: DrawnCar): DrawingId {
  if (car.body === null) return "covered";

  const make = car.make.trim().toLowerCase().replaceAll(" ", "-");
  const name = car.model.trim().toLowerCase();

  for (const [drawing, [model, first, last, body, twin]] of Object.entries(makes.get(make) ?? {}))
    if (body === car.body && car.year >= first && car.year <= last && model.test(name))
      return twin ?? `${make}_${drawing}`;

  return car.body;
}
