import type { BodyType } from "@junkyard-index/inventory/search-card";
import type { MakePage } from "@junkyard-index/marketing/make-catalog";
import type { ModelPage } from "@junkyard-index/marketing/model-catalog";
import { drawingFor, drawingIndex } from "@junkyard-index/marketing/stand-in/drawing-index";
import { type NeededDrawing, writeNeeded } from "@junkyard-index/marketing/stand-in/page-art";
import { yardPlace } from "@junkyard-index/marketing/stand-in/scene";
import { Effect } from "effect";
import { readPageArt } from "../infrastructure/drawing-art.ts";
import type { OgCard, OgCarTile, OgTilePalette } from "./card.ts";

type DrawingId = ReturnType<typeof drawingFor>;

type Assets = Parameters<typeof readPageArt>[0];

interface TileStyle {
  readonly palette: OgTilePalette;
  readonly paintHex: string;
  readonly darkPaint: boolean;
  readonly horizon: OgCarTile["horizon"];
  readonly fence: OgCarTile["fence"];
  readonly flipCar: boolean;
  readonly props: readonly { readonly name: string; readonly x: number }[];
  readonly landmarks: readonly { readonly name: string; readonly x: number }[];
}

/** Matches the exact three-card dark palette from public/social-card.png. */
const SHOWCASE_STYLES: readonly TileStyle[] = [
  {
    palette: "olive",
    paintHex: "#c05d52",
    darkPaint: true,
    horizon: "hills",
    fence: "block",
    flipCar: false,
    props: [
      { name: "stack", x: 54 },
      { name: "loader", x: 252 },
    ],
    landmarks: [{ name: "weeds", x: 28 }],
  },
  {
    palette: "slate",
    paintHex: "#6486ab",
    darkPaint: true,
    horizon: "hills",
    fence: "block",
    flipCar: true,
    props: [
      { name: "tank", x: 24 },
      { name: "pole", x: 186 },
      { name: "stack", x: 318 },
    ],
    landmarks: [{ name: "barrels", x: 332 }],
  },
  {
    palette: "warm",
    paintHex: "#cba962",
    darkPaint: false,
    horizon: "hills",
    fence: "block",
    flipCar: false,
    props: [
      { name: "tank", x: 28 },
      { name: "pole", x: 184 },
      { name: "stack", x: 336 },
    ],
    landmarks: [{ name: "gate", x: 138 }],
  },
];

const HERO_STYLE: TileStyle = {
  palette: "slate",
  paintHex: "#6486ab",
  darkPaint: true,
  horizon: "hills",
  fence: "block",
  flipCar: false,
  props: [
    { name: "stack", x: 46 },
    { name: "pole", x: 250 },
    { name: "loader", x: 392 },
  ],
  landmarks: [
    { name: "weeds", x: 28 },
    { name: "barrels", x: 458 },
  ],
};

function hashSeed(input: string): number {
  let hash = 2166136261;

  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }

  return hash >>> 0;
}

const YARD_PALETTES: readonly OgTilePalette[] = ["olive", "slate", "warm"];

const HERO_PAINTS: readonly { readonly hex: string; readonly dark: boolean }[] = [
  { hex: "#c05d52", dark: true },
  { hex: "#6486ab", dark: true },
  { hex: "#cba962", dark: false },
];

type IndexMakeEntry = Readonly<
  Record<
    string,
    readonly [
      model: RegExp,
      first: number,
      last: number,
      body: BodyType,
      twin?: `${string}_${string}`,
    ]
  >
>;

const indexByMake = new Map<string, IndexMakeEntry>(Object.entries(drawingIndex));

function normalizeMakeKey(makeName: string): string {
  return makeName.trim().toLowerCase().replaceAll(" ", "-");
}

function dominantBodyType(page: ModelPage): BodyType | null {
  const counts = new Map<BodyType, number>();

  for (const body of Object.values(page.bodyTypes ?? {})) {
    if (body === null) continue;
    counts.set(body, (counts.get(body) ?? 0) + 1);
  }

  let best: BodyType | null = null;
  let bestCount = 0;

  for (const [body, count] of counts) {
    if (count > bestCount) {
      best = body;
      bestCount = count;
    }
  }

  return best;
}

function pickModelDrawing(page: ModelPage): NeededDrawing {
  const makeKey = normalizeMakeKey(page.make.name);
  const modelLower = page.model.name.trim().toLowerCase();
  const entries = indexByMake.get(makeKey);
  const preferredBody = dominantBodyType(page);

  if (entries) {
    let best: {
      readonly drawing: DrawingId;
      readonly body: BodyType;
      readonly score: number;
    } | null = null;

    for (const [key, [pattern, first, last, body, twin]] of Object.entries(entries)) {
      if (!pattern.test(modelLower)) continue;

      const overlaps = page.model.minYear <= last && page.model.maxYear >= first;

      const score =
        (overlaps ? 100 : 0) + (preferredBody === body ? 20 : 0) + Math.min(last, 2026) / 1000;

      if (best === null || score > best.score) {
        best = {
          drawing: twin ?? `${makeKey}_${key}`,
          body,
          score,
        };
      }
    }

    if (best !== null) return { drawing: best.drawing, body: best.body };
  }

  if (preferredBody !== null) {
    const midYear = Math.round((page.model.minYear + page.model.maxYear) / 2);

    const drawing = drawingFor({
      make: page.make.name,
      model: page.model.name,
      year: midYear,
      body: preferredBody,
    });

    return { drawing, body: preferredBody };
  }

  return { drawing: "sedan", body: "sedan" };
}

function pickMakeDrawings(page: MakePage): readonly NeededDrawing[] {
  const makeKey = normalizeMakeKey(page.name);
  const entries = indexByMake.get(makeKey);

  if (!entries) return [{ drawing: "sedan", body: "sedan" }];

  const picked: NeededDrawing[] = [];
  const seen = new Set<string>();

  const pushDrawing = (drawing: DrawingId, body: BodyType) => {
    if (seen.has(drawing)) return;
    seen.add(drawing);
    picked.push({ drawing, body });
  };

  // Prefer the make's top listed models first, selecting one signature generation per model.
  for (const model of page.models) {
    if (picked.length >= 3) break;
    const modelLower = model.name.trim().toLowerCase();

    for (const [key, [pattern, , , body, twin]] of Object.entries(entries)) {
      if (!pattern.test(modelLower)) continue;
      const id = twin ?? `${makeKey}_${key}`;

      if (!seen.has(id)) {
        pushDrawing(id, body);
        break;
      }
    }
  }

  // Fill remaining slots with additional distinct drawings from the same make if available.
  if (picked.length < 3) {
    for (const [key, [, , , body, twin]] of Object.entries(entries)) {
      if (picked.length >= 3) break;
      pushDrawing(twin ?? `${makeKey}_${key}`, body);
    }
  }

  return picked.length > 0 ? picked : [{ drawing: "sedan", body: "sedan" }];
}

function buildTileFromStyle(style: TileStyle, carMarkup: string): OgCarTile {
  return {
    palette: style.palette,
    paintHex: style.paintHex,
    darkPaint: style.darkPaint,
    horizon: style.horizon,
    fence: style.fence,
    props: style.props,
    landmarks: style.landmarks,
    carMarkup,
    flipCar: style.flipCar,
  };
}

export const buildModelOgCard = Effect.fnUntraced(function* (
  page: ModelPage,
  assets: Assets,
  origin: URL,
) {
  const needed = pickModelDrawing(page);
  const art = yield* readPageArt(assets, origin, writeNeeded([needed]));
  const baseDefs = art["base"] ?? "";
  const carMarkup = art[needed.drawing] ?? art[needed.body ?? "sedan"] ?? "";

  const seed = hashSeed(`${page.make.slug}/${page.model.slug}`);
  const paint = HERO_PAINTS[seed % HERO_PAINTS.length] ?? { hex: "#c05d52", dark: true };
  const palette = YARD_PALETTES[(seed >>> 3) % YARD_PALETTES.length] ?? "slate";

  const tile: OgCarTile = {
    ...HERO_STYLE,
    palette,
    paintHex: paint.hex,
    darkPaint: paint.dark,
    carMarkup,
  };

  return {
    kind: "model",
    title: page.model.title,
    baseDefs,
    tile,
  } satisfies OgCard;
});

export const buildMakeOgCard = Effect.fnUntraced(function* (
  page: MakePage,
  assets: Assets,
  origin: URL,
) {
  const needed = pickMakeDrawings(page);
  const art = yield* readPageArt(assets, origin, writeNeeded(needed));
  const baseDefs = art["base"] ?? "";

  const tiles: OgCarTile[] = [];

  if (needed.length >= 3) {
    for (let i = 0; i < 3; i++) {
      const item = needed[i];
      const style = SHOWCASE_STYLES[i];

      if (!item || !style) continue;
      const carMarkup = art[item.drawing] ?? art[item.body ?? "sedan"] ?? "";

      if (carMarkup) tiles.push(buildTileFromStyle(style, carMarkup));
    }
  } else {
    const item = needed[0];
    const seed = hashSeed(page.slug);
    const paint = HERO_PAINTS[seed % HERO_PAINTS.length] ?? { hex: "#c05d52", dark: true };
    const palette = YARD_PALETTES[(seed >>> 3) % YARD_PALETTES.length] ?? "olive";
    const carMarkup = item ? (art[item.drawing] ?? art[item.body ?? "sedan"] ?? "") : "";

    if (carMarkup) {
      tiles.push({
        ...HERO_STYLE,
        palette,
        paintHex: paint.hex,
        darkPaint: paint.dark,
        carMarkup,
      });
    }
  }

  return {
    kind: "make",
    name: page.name,
    baseDefs,
    tiles,
  } satisfies OgCard;
});

export const buildYardOgCard = Effect.fnUntraced(function* (
  yard: {
    readonly name: string;
    readonly city: string;
    readonly state: string;
    readonly yardKey: string;
  },
  assets: Assets,
  origin: URL,
) {
  const art = yield* readPageArt(assets, origin, "sedan");
  const baseDefs = art["base"] ?? "";
  const place = yardPlace(yard.yardKey, yard.state);
  const seed = hashSeed(yard.yardKey);
  const palette = YARD_PALETTES[seed % YARD_PALETTES.length] ?? "olive";

  return {
    kind: "yard",
    name: yard.name,
    city: yard.city,
    state: yard.state,
    palette,
    horizon: place.horizon,
    fence: place.fence,
    props: place.behind.filter((item) => item.x < 760),
    landmarks: place.foot.filter((item) => item.x < 760),
    baseDefs,
  } satisfies OgCard;
});
