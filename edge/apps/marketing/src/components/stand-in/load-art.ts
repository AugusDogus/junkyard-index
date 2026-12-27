import type { BodyType } from "@junkyard-index/inventory/search-card";
import { bodyArt, modelArt, wheelArt } from "./car-art.ts";
import type { MakeSpecs } from "./model-spec.ts";
import { sceneArt } from "./scene-art.ts";

// Loaded only after a photo fails, so pages whose photos work never download a drawing for them.
const makes = new Map<string, () => Promise<{ readonly default: MakeSpecs }>>([
  ["acura", () => import("./models/acura.ts")],
  ["buick", () => import("./models/buick.ts")],
  ["cadillac", () => import("./models/cadillac.ts")],
  ["chevrolet", () => import("./models/chevrolet.ts")],
  ["chrysler", () => import("./models/chrysler.ts")],
  ["dodge", () => import("./models/dodge.ts")],
  ["ford", () => import("./models/ford.ts")],
  ["gmc", () => import("./models/gmc.ts")],
  ["honda", () => import("./models/honda.ts")],
  ["hyundai", () => import("./models/hyundai.ts")],
  ["jeep", () => import("./models/jeep.ts")],
  ["kia", () => import("./models/kia.ts")],
  ["lincoln", () => import("./models/lincoln.ts")],
  ["mazda", () => import("./models/mazda.ts")],
  ["mercury", () => import("./models/mercury.ts")],
  ["nissan", () => import("./models/nissan.ts")],
  ["pontiac", () => import("./models/pontiac.ts")],
  ["saturn", () => import("./models/saturn.ts")],
  ["subaru", () => import("./models/subaru.ts")],
  ["toyota", () => import("./models/toyota.ts")],
  ["volkswagen", () => import("./models/volkswagen.ts")],
]);

const bodyNames: readonly BodyType[] = [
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
];

/** A body type read back from the page. */
export const bodyNamed = (name: string | undefined): BodyType | null =>
  bodyNames.find((body) => body === name) ?? null;

/** One drawing's art, from its make's file. */
export async function fetchArt(id: string): Promise<string | null> {
  const body = id === "covered" ? id : bodyNamed(id);

  if (body) return bodyArt(body);

  const [make = "", name = ""] = id.split("_");
  const spec = (await makes.get(make)?.())?.default[name];

  return spec ? modelArt(id, spec) : null;
}

// What this file has put in the page. The page's own art is not counted: a search page takes its art
// along when the results change, while a card that is still listed keeps its picture.
const added = new Set<string>();

function add(name: string, markup: string) {
  if (added.has(name)) return;
  added.add(name);

  const holder = document.createElement("div");
  holder.className = "si-art";
  holder.innerHTML = `<svg aria-hidden="true"><defs>${markup}</defs></svg>`;
  document.body.append(holder);
}

/** Makes sure this page holds a drawing. Resolves to false when there is none by that name. */
export async function loadArt(id: string): Promise<boolean> {
  if (!added.has(id)) {
    const art = await fetchArt(id);

    if (art === null) return false;
    add(id, art);
  }

  add("base", sceneArt + wheelArt);

  return true;
}
