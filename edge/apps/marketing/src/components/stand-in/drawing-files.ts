import type { BodyType } from "@junkyard-index/inventory/search-card";
import { bodies } from "./bodies.ts";
import { bodyArt, modelArt, wheelArt } from "./car-art.ts";
import type { MakeSpecs } from "./model-spec.ts";
import chevrolet from "./models/chevrolet.ts";
import chrysler from "./models/chrysler.ts";
import dodge from "./models/dodge.ts";
import ford from "./models/ford.ts";
import gmc from "./models/gmc.ts";
import honda from "./models/honda.ts";
import hyundai from "./models/hyundai.ts";
import jeep from "./models/jeep.ts";
import nissan from "./models/nissan.ts";
import pontiac from "./models/pontiac.ts";
import toyota from "./models/toyota.ts";
import volkswagen from "./models/volkswagen.ts";
import { sceneArt } from "./scene-art.ts";

const makes: readonly (readonly [string, MakeSpecs])[] = Object.entries({
  chevrolet,
  chrysler,
  dodge,
  ford,
  gmc,
  honda,
  hyundai,
  jeep,
  nissan,
  pontiac,
  toyota,
  volkswagen,
});

const isBody = (name: string): name is BodyType => Object.hasOwn(bodies, name);

/**
 * Every drawing as markup, one file per make plus `base`: the yard, the wheels, the body types and
 * the cover. The site build writes these; pages take the few they show (page-art.ts).
 */
export const drawingFiles = {
  base: {
    base: sceneArt + wheelArt,
    ...Object.fromEntries(
      Object.keys(bodies)
        .filter(isBody)
        .map((body) => [body, bodyArt(body)]),
    ),
    covered: bodyArt("covered"),
  },
  ...Object.fromEntries(
    makes.map(([make, specs]) => [
      make,
      Object.fromEntries(
        Object.entries(specs).map(([name, spec]) => {
          const id = `${make}_${name}`;

          return [id, modelArt(id, spec)];
        }),
      ),
    ]),
  ),
};
