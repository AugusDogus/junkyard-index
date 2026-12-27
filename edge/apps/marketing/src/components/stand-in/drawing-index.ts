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
    "impala-2006": [/^impala\b/u, 2006, 2013, "sedan"],
  },
  chrysler: {
    "town-country-2008": [/^town and country\b/u, 2008, 2016, "minivan"],
    "200-2011": [/^200\b/u, 2011, 2014, "sedan"],
    "200-2015": [/^200\b/u, 2015, 2017, "sedan"],
  },
  dodge: {
    "caliber-2007": [/^caliber\b/u, 2007, 2012, "hatchback"],
    "caravan-1996": [/^(?:grand )?caravan\b/u, 1996, 2000, "minivan"],
    "avenger-2008": [/^avenger\b/u, 2008, 2014, "sedan"],
    "durango-2004": [/^durango\b/u, 2004, 2009, "suv"],
    "nitro-2007": [/^nitro\b/u, 2007, 2012, "suv"],
    "ram-2002": [/^ram(?: pickup| 1500)?$/u, 2002, 2008, "pickup"],
    "caravan-1984": [/^(?:grand )?caravan\b/u, 1984, 1990, "minivan"],
  },
  ford: {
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
    "accord-2003": [/^accord\b/u, 2003, 2007, "sedan"],
    "civic-2006": [/^civic\b/u, 2006, 2011, "sedan"],
  },
  jeep: {
    "grand-cherokee-1999": [/^grand cherokee\b/u, 1999, 2004, "suv"],
    "patriot-2007": [/^patriot\b/u, 2007, 2017, "suv"],
  },
  nissan: {
    "altima-2007": [/^altima\b/u, 2007, 2012, "sedan"],
  },
  toyota: {
    "camry-2007": [/^camry\b/u, 2007, 2011, "sedan"],
  },
  volkswagen: {
    "jetta-2005": [/^jetta\b/u, 2005, 2010, "sedan"],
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
