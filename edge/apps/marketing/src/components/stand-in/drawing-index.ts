import type { BodyType } from "@junkyard-index/inventory/search-card";
import type { DrawingId } from "./drawing-id.ts";

/** Which cars a drawing is for: lowercase model name, first and last model year, body. */
type Rule = readonly [model: RegExp, first: number, last: number, body: BodyType];

/**
 * Every model drawing we have, without the drawings themselves, so the Worker that picks them stays
 * small. `models/<make>.ts` holds one drawing per entry here.
 */
export const drawingIndex = {
  chevrolet: {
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
    "town-country-2001": [/^town and country\b/u, 2001, 2007, "minivan"],
    "town-country-2008": [/^town and country\b/u, 2008, 2016, "minivan"],
    "200-2015": [/^200\b/u, 2015, 2017, "sedan"],
  },
  dodge: {
    "journey-2009": [/^journey\b/u, 2009, 2020, "suv"],
    "ram-1994": [/^ram(?: pickup| 1500)?$/u, 1994, 2001, "pickup"],
    "caliber-2007": [/^caliber\b/u, 2007, 2012, "hatchback"],
    "caravan-1996": [/^(?:grand )?caravan\b/u, 1996, 2000, "minivan"],
    "avenger-2008": [/^avenger\b/u, 2008, 2014, "sedan"],
    "durango-2004": [/^durango\b/u, 2004, 2009, "suv"],
    "nitro-2007": [/^nitro\b/u, 2007, 2012, "suv"],
    "ram-2002": [/^ram(?: pickup| 1500)?$/u, 2002, 2008, "pickup"],
    "caravan-1984": [/^(?:grand )?caravan\b/u, 1984, 1990, "minivan"],
  },
  ford: {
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
    "altima-2002": [/^altima\b/u, 2002, 2006, "sedan"],
    "sentra-2013": [/^sentra\b/u, 2013, 2019, "sedan"],
    "rogue-2008": [/^rogue\b/u, 2008, 2013, "suv"],
    "altima-2013": [/^altima\b/u, 2013, 2018, "sedan"],
    "altima-2007": [/^altima\b/u, 2007, 2012, "sedan"],
  },
  toyota: {
    "camry-1997": [/^camry\b/u, 1997, 2001, "sedan"],
    "camry-2002": [/^camry\b/u, 2002, 2006, "sedan"],
    "camry-2007": [/^camry\b/u, 2007, 2011, "sedan"],
  },
  volkswagen: {
    "jetta-2005": [/^jetta\b/u, 2005, 2010, "sedan"],
  },
  hyundai: {
    "sonata-2011": [/^sonata\b/u, 2011, 2014, "sedan"],
  },
  gmc: {
    "acadia-2007": [/^acadia\b/u, 2007, 2016, "suv"],
  },
  pontiac: {
    "g6-2005": [/^g6\b/u, 2005, 2010, "sedan"],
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

  for (const [drawing, [model, first, last, body]] of Object.entries(makes.get(make) ?? {}))
    if (body === car.body && car.year >= first && car.year <= last && model.test(name))
      return `${make}_${drawing}`;

  return car.body;
}
