import type { BodyType } from "@junkyard-index/inventory/search-card";
import { type DrawingId, domId } from "./drawing-id.ts";

/** Markup by drawing name, as one drawing file holds it or as one page needs it. */
export type Art = Readonly<Record<string, string>>;

/** A drawing on a page, and the body type to show if its file does not have it yet. */
export interface NeededDrawing {
  readonly drawing: DrawingId;
  readonly body: BodyType | null;
}

/** The needed drawings as one short text, such as "ford_f150-1997:pickup,sedan,covered". */
export const writeNeeded = (needed: Iterable<NeededDrawing>): string =>
  [
    ...new Set(
      [...needed].map(({ drawing, body }) =>
        drawing.includes("_") ? `${drawing}:${body ?? "covered"}` : drawing,
      ),
    ),
  ].join(",");

/** The drawing files that hold them. */
export function filesFor(needed: string): readonly string[] {
  if (!needed) return [];

  const makes = needed
    .split(",")
    .flatMap((entry) => (entry.includes("_") ? entry.split("_", 1) : []));

  return ["base", ...new Set(makes)];
}

/**
 * The art for one page: each needed drawing once, and the yard they stand in. During a release the
 * list can name a drawing the files do not have yet. Its body type then stands in under its name.
 */
export function pageArt(needed: string, files: ReadonlyMap<string, Art>) {
  const base = files.get("base");
  const art = new Map<string, string>();

  if (needed && base) {
    art.set("base", base["base"] ?? "");

    for (const entry of needed.split(",")) {
      const [drawing = "", body = "covered"] = entry.split(":");
      const [make = ""] = drawing.split("_");
      const own = (drawing.includes("_") ? files.get(make) : base)?.[drawing];

      if (own === undefined) {
        art.set(body, base[body] ?? "");
        art.set(drawing, `<g id="${domId(drawing)}"><use href="#${domId(body)}"/></g>`);
      } else art.set(drawing, own);
    }
  }

  return Object.fromEntries(art);
}

/** Art as it sits in a page. Out of sight, and only there to be pointed at. */
export function artMarkup(art: Art): string {
  const markup = Object.values(art).join("");

  return markup
    ? `<div class="si-art"><svg aria-hidden="true"><defs>${markup}</defs></svg></div>`
    : "";
}
