import type { BodyType } from "@junkyard-index/inventory/search-card";
import { bodyArt, modelArt, wheelArt } from "./car-art.ts";
import type { DrawingId } from "./drawing-id.ts";
import type { MakeDrawings } from "./model-drawing.ts";
import chevrolet from "./models/chevrolet.ts";
import chrysler from "./models/chrysler.ts";
import dodge from "./models/dodge.ts";
import ford from "./models/ford.ts";
import honda from "./models/honda.ts";
import jeep from "./models/jeep.ts";
import nissan from "./models/nissan.ts";
import toyota from "./models/toyota.ts";
import volkswagen from "./models/volkswagen.ts";
import { sceneArt } from "./scene-art.ts";

// Every drawing, for the server. Browsers get the ones a page shows, or load one make's file when a
// photo fails (load-art.ts).
const makes = new Map<string, MakeDrawings>(
  Object.entries({ chevrolet, chrysler, dodge, ford, honda, jeep, nissan, toyota, volkswagen }),
);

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
  const model = car.model.trim().toLowerCase();

  for (const [name, drawing] of Object.entries(makes.get(make) ?? {})) {
    const [first, last] = drawing.years;

    if (
      drawing.body === car.body &&
      car.year >= first &&
      car.year <= last &&
      drawing.model.test(model)
    )
      return `${make}_${name}`;
  }

  return car.body;
}

function artOf(id: DrawingId): string {
  const [make = "", name] = id.split("_");
  const drawing = name === undefined ? undefined : makes.get(make)?.[name];

  return drawing ? modelArt(id, drawing.spec) : "";
}

const isModel = (id: DrawingId): id is `${string}_${string}` => id.includes("_");

/**
 * The art for one page by name: each needed drawing once, plus `base`, the yard and the wheels that
 * every picture uses. Empty when every car has a photo.
 */
export function artFor(ids: Iterable<DrawingId>) {
  const needed = [...new Set(ids)];

  if (needed.length === 0) return {};

  return {
    base: sceneArt + wheelArt,
    ...Object.fromEntries(needed.map((id) => [id, isModel(id) ? artOf(id) : bodyArt(id)])),
  };
}

/** Every model drawing by its id. */
export const modelDrawings = [...makes].flatMap(([make, drawings]) =>
  Object.entries(drawings).map(([name, drawing]) => ({ id: `${make}_${name}` as const, drawing })),
);
