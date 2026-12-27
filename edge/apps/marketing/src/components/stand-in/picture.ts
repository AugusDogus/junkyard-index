import type { BodyType } from "@junkyard-index/inventory/search-card";
import { domId } from "./drawing-id.ts";
import { type Paint, paintFor } from "./paint.ts";
import { viewFor, yardPlace } from "./scene.ts";
import { mix, seedOf } from "./seed.ts";

export interface StandInCar {
  /** Anything stable per car: the VIN. The same car always gets the same picture. */
  readonly id: string;
  /** A DrawingId, once it has been through the page. */
  readonly drawing: string;
  readonly body: BodyType | null;
  readonly color: string | null;
  /** The yard as "source:code", so a yard looks the same on every page. */
  readonly yard: string;
  readonly state: string;
  /** When it reached the yard, as an ISO date. Sets the season. */
  readonly arrival: string | null;
}

/**
 * A search card is 2:1. The photo dialog shows the middle of the same picture at 4:3, and so does a
 * yard row, with heavier lines because it is small.
 */
export type StandInSize = "card" | "dialog" | "thumb";

const bodyNames: Readonly<Record<BodyType, string>> = {
  sedan: "sedan",
  coupe: "coupe",
  hatchback: "hatchback",
  wagon: "station wagon",
  convertible: "convertible",
  suv: "SUV",
  pickup: "pickup",
  crew: "crew-cab pickup",
  van: "van",
  minivan: "minivan",
  box: "box truck",
  semi: "semi truck",
  motorcycle: "motorcycle",
};

function describe(car: StandInCar, paint: Paint | null): string {
  if (car.body === null) return "No photo from the yard. Drawing of a covered car.";

  const words = [paint?.name, bodyNames[car.body]].filter(Boolean).join(" ");
  const article = /^(?:[aeio]|SUV)/u.test(words) ? "an" : "a";

  return `No photo from the yard. Drawing of ${article} ${words}, not the actual vehicle.`;
}

const TOP = 80;
const FOOT = 146;
const period = { metal: 9, plank: 21, block: 34, chain: 12, sheet: 60 } as const;

const use = (className: string, name: string, x: number, y: number) =>
  `<use class="${className}" href="#si-${name}" x="${x}" y="${y}"/>`;

export interface Picture {
  /** What a screen reader says instead. */
  readonly label: string;
  /** The inside of a tile. Built from our own shape names and numbers only, never page text. */
  readonly markup: string;
}

export function picture(car: StandInCar, size: StandInSize): Picture {
  const crop = size !== "card";
  const paint = paintFor(car.color);
  const place = yardPlace(car.yard, car.state);
  const view = viewFor(car.id, car.state, car.arrival);
  const seed = seedOf(car.id);
  const left = crop ? view.center - 133 : 0;
  const right = crop ? view.center + 133 : 400;
  const low = view.time === 0 || view.time === 3;
  const grey = view.sky === "overcast" || view.sky === "snowfall";
  const seen = (x: number) => x > left - 118 && x < right;
  const scale = (crop ? 0.78 : view.scale).toFixed(3);

  const behind = place.behind
    .map(({ name, x }) => ({ name, x: x - view.pan }))
    .filter(({ x }) => seen(x))
    .map(({ name, x }) => use(name === "tree" ? "si-leaf" : "si-prop", `p-${name}`, x, TOP))
    .join("");

  const foot = place.foot
    .map(({ name, x }) => ({ name, x: x - view.pan }))
    .filter(({ x }) => seen(x))
    .map(({ name, x }) =>
      use(name === "weeds" ? "si-weed" : "si-landmark", `l-${name}`, x, FOOT + 1),
    )
    .join("");

  const sky = grey
    ? use("si-cloud", "overcast", 0, -(mix(seed, 9) % 8))
    : `<circle class="si-sun" cx="${left + 40 + (mix(seed, 7) % (right - left - 80))}" cy="${18 + (mix(seed, 8) % 18) + (low ? 22 : 0)}" r="9"/>`;

  return {
    label: describe(car, paint),
    markup:
      `<svg aria-hidden="true" class="si" viewBox="${crop ? `${left} 0 266 200` : "0 0 400 200"}" preserveAspectRatio="xMidYMid slice"` +
      ` data-size="${size}" data-paint="${paint ? (paint.dark ? "dark" : "light") : "none"}" data-time="${view.time}" data-season="${view.season}" data-fence="${place.tint}"` +
      `${paint ? ` style="--si-color:${paint.fill}"` : ""}><g class="si-scene">` +
      `<path class="si-sky" d="M0 0H400V90H0Z"/>` +
      sky +
      use("si-land", `h-${place.horizon}`, -(Math.round(view.pan / 7) % 160), TOP - 58) +
      (view.sky === "clouds"
        ? use(
            "si-cloud",
            "clouds",
            left + (mix(seed, 9) % (crop ? 90 : 210)),
            6 + (mix(seed, 11) % 14),
          )
        : "") +
      behind +
      `<path class="si-ground" d="M0 ${FOOT}H400V200H0Z"/>` +
      `<path class="si-fence${place.fence === "chain" ? " si-mesh" : ""}" d="M0 ${TOP}H400V${FOOT}H0Z"/>` +
      use("si-slats", `f-${place.fence}`, -(view.pan % period[place.fence]), TOP - 6) +
      `<path class="si-rail" d="M0 ${TOP}H400"/>` +
      (view.season === "snow"
        ? `<path class="si-snow" d="M0 ${TOP - 2}H400M0 ${FOOT + 1}H400"/>`
        : "") +
      foot +
      (view.sky === "snowfall" ? use("si-flake", "flakes", 0, 0) : "") +
      `</g><use class="si-car" href="#${domId(car.drawing)}" transform="translate(${view.center} ${crop ? 164 : view.ground}) scale(${view.right ? "-" : ""}${scale} ${scale})"/></svg>`,
  };
}
