import { mix } from "./seed.ts";

export type HorizonName = "mesa" | "peaks" | "palms" | "pines" | "hills" | "plains";

const pine = (x: number, h: number) =>
  `M${x} ${58 - h}l${h * 0.2} ${h * 0.38}h${-h * 0.09}l${h * 0.18} ${h * 0.32}h${-h * 0.12}l${h * 0.21} ${h * 0.3 + 2}h${-h * 0.76}l${h * 0.21} ${-h * 0.3 - 2}h${-h * 0.12}l${h * 0.18} ${-h * 0.32}h${-h * 0.09}Z`;

const palm = (x: number, h: number, lean: number) => {
  const y = 58 - h;
  const top = x + lean;

  return (
    `M${x - 1.6} 60Q${x + lean * 0.3} ${58 - h * 0.5} ${top - 1} ${y}H${top + 1.4}Q${x + lean * 0.4 + 3} ${58 - h * 0.5} ${x + 2} 60Z` +
    [
      [-15, 5],
      [-12, -5],
      [-3, -10],
      [9, -8],
      [15, 0],
      [11, 9],
    ]
      .map(
        ([dx = 0, dy = 0]) =>
          `M${top} ${y}Q${top + dx * 0.55} ${y + dy - 5} ${top + dx} ${y + dy + 2}Q${top + dx * 0.5} ${y + dy * 0.4 + 1} ${top} ${y + 2}Z`,
      )
      .join("")
  );
};

const tidy = (d: string) => d.replace(/-?\d+\.\d+/gu, (n) => String(Number(Number(n).toFixed(1))));

/** Far silhouettes, 560 wide. */
const horizons: Readonly<Record<HorizonName, string>> = {
  mesa: "M0 60V44L22 42L30 26H92L98 40L128 43L170 46L182 34H206L212 20H268L276 38L300 44L352 46L362 30H438L446 42L500 45L514 34H560V60Z",
  peaks:
    "M0 60V42L34 20L50 30L76 8L104 32L122 24L158 46L196 22L214 32L244 12L282 40L304 30L338 48L374 18L392 28L418 14L456 40L486 26L522 44L560 24V60Z",
  palms: tidy(
    "M0 60V54Q140 48 280 53T560 52V60Z" +
      palm(44, 38, 5) +
      palm(66, 26, -4) +
      palm(168, 32, 6) +
      palm(262, 40, -5) +
      palm(282, 28, 5) +
      palm(396, 34, -6) +
      palm(470, 40, 5) +
      palm(492, 27, -3),
  ),
  pines: tidy(
    "M0 60V52Q140 46 280 51T560 50V60Z" +
      [
        14, 34, 50, 78, 96, 128, 146, 160, 196, 214, 240, 258, 290, 306, 334, 352, 366, 402, 420,
        446, 462, 494, 510, 540,
      ]
        .map((x, i) => pine(x, 22 + ((i * 7) % 5) * 5))
        .join(""),
  ),
  hills:
    "M0 60V40C40 24 80 20 122 34C150 22 196 14 240 32C276 24 310 26 340 36C378 18 430 18 470 34C500 26 530 28 560 36V60Z",
  plains:
    "M0 60V52C120 49 240 53 360 50C440 48 500 51 560 50V60ZM300 51V34C300 28 316 28 316 34V51ZM318 51V38C318 33 332 33 332 38V51ZM430 51V44L444 37L458 44V51Z",
};

/** A car body in a stack, windows cut out so it reads as a car. Holes are drawn the other way round. */
const hulk = (x: number, y: number) =>
  `M${x} ${y + 15}v-6q0 -3 5 -4l14 -1.500q8 -6.500 16 -6.500h13q8 0 14 6l13 2q5 1 5 4v6h-7a5.500 5.500 0 0 0 -11 0h-33a5.500 5.500 0 0 0 -11 0zM${x + 24} ${y + 3.5}h11v-4.500q-6 0.500 -11 4.500zM${x + 38} ${y + 3.5}h19q-4 -4.500 -10 -4.500h-9z`;

/**
 * What stands behind the fence, drawn from its own left edge. The fence top is y = 0 and every
 * shape continues below it, so nothing floats.
 */
const props = {
  stack: hulk(4, -20) + hulk(0, -38) + hulk(6, -2),
  tower: hulk(2, -20) + hulk(7, -38) + hulk(0, -56) + hulk(4, -2),
  pair: hulk(0, -19) + hulk(5, -1) + hulk(84, -4),
  crane:
    "M4 14V-8H40V14ZM10 -8V-22H26L32 -8ZM13 -11H26L23.500 -19H13ZM30 -10L88 -66L92 -63L38 -6ZM88.500 -64H90.500V-34H88.500ZM80 -34H99L96 -28H83ZM83 -27L77 -16L85 -10L83 -17L88 -27ZM96 -27L102 -16L94 -10L96 -17L91 -27Z",
  loader:
    "M4 14V-10H16L21 -32H48V-10H60V14ZM25 -28L22 -13H44V-28ZM48 -14L74 -40L78 -36L54 -8ZM72 -48H77V-34H102V-30H72Z",
  pole: "M9 14V-60H12V14ZM10 -60H38V-57H10ZM28 -57H40L37 -52H31Z",
  wires:
    "M9 14V-58H12V14ZM-2 -53H23V-50.500H-2ZM2 -44H19V-42H2ZM-70 -44Q-32 -32 1 -52L1 -51Q-32 -31 -70 -43ZM21 -52Q64 -30 118 -44V-43Q64 -29 21 -51Z",
  shed: "M0 14V-18L34 -32L68 -18V14ZM8 -12V-2H22V-12ZM30 -12V14H56V-12Z",
  tree: "M24 14V-10H29V14ZM26 -52C38 -52 43 -44 41 -38C51 -35 52 -22 44 -17C40 -8 31 -7 26 -11C21 -7 11 -8 8 -17C0 -22 1 -35 11 -38C10 -45 15 -52 26 -52Z",
  tank: "M4 14V-30Q4 -36 24 -36Q44 -36 44 -30V14ZM10 -27H13V6H10ZM52 14V-20Q52 -25 66 -25Q80 -25 80 -20V14Z",
} as const;

export type PropName = keyof typeof props;

const spans = (from: number, to: number, step: number) =>
  Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);

/** Fence faces, 72 high from y = 0. Each is wide enough to slide by one period under a card. */
const block = [14, 28, 42, 56]
  .map(
    (y, row) =>
      `M0 ${y}H600` +
      spans(row % 2 ? 17 : 0, 600, 34)
        .map((x) => `M${x} ${y}v14`)
        .join(""),
  )
  .join("");

const fences = {
  metal: spans(0, 600, 9)
    .map((x) => `M${x} 0V72`)
    .join(""),
  plank: spans(0, 600, 21)
    .map((x) => `M${x} 0V72`)
    .join(""),
  block,
  chain:
    spans(-72, 600, 12)
      .map((x) => `M${x} 72l72 -72`)
      .join("") +
    spans(0, 672, 12)
      .map((x) => `M${x} 72l-72 -72`)
      .join(""),
  sheet:
    spans(0, 600, 60)
      .map((x) => `M${x} 0V72M${x + 3} 6h.1M${x + 3} 36h.1M${x + 3} 66h.1`)
      .join("") + "M0 36H600",
} as const;

/** Things along the foot of the fence, drawn from their own left edge with the ground at y = 0. */
const landmarks = {
  gate: "M0 0V-68H4V0ZM112 0V-68H116V0ZM4 -62H57V-59H4ZM4 -8H57V-5H4ZM59 -62H112V-59H59ZM59 -8H112V-5H59ZM54.500 -62H57V-5H54.500ZM59 -62H61.500V-5H59ZM6 -10L53 -59L55 -57L8 -8ZM61 -57L63 -59L110 -10L108 -8Z",
  barrels:
    "M0 0V-24H16V0ZM0 -17H16V-15.500H0ZM0 -9H16V-7.500H0ZM20 0V-24H36V0ZM20 -17H36V-15.500H20ZM20 -9H36V-7.500H20Z",
  weeds:
    "M0 1Q2 -8 -3 -13Q4 -8 4 0Q5 -10 9 -17Q9 -8 7 0Q11 -6 15 -9Q12 -4 10 1ZM30 1Q31 -5 28 -9Q33 -5 33 0Q35 -7 38 -11Q38 -5 36 1Z",
  blocks: "M0 0V-14H40V0ZM19 -14H21V0H19ZM10 -14V-28H50V-14ZM29 -28H31V-14H29Z",
} as const;

export type LandmarkName = keyof typeof landmarks;

export type FenceName = keyof typeof fences;

const group = (prefix: string, outlines: Readonly<Record<string, string>>) =>
  Object.entries(outlines)
    .map(([name, d]) => `<path id="si-${prefix}-${name}" d="${d}"/>`)
    .join("");

const flakes = Array.from(
  { length: 46 },
  (_, i) => `M${mix(i, 1) % 400} ${mix(i, 2) % 150}h.1`,
).join("");

/** Every shape a yard can be put together from. */
export const sceneArt =
  group("h", horizons) +
  group("p", props) +
  group("f", fences) +
  group("l", landmarks) +
  `<g id="si-clouds"><path d="M0 12C0 6 7 5 10 7C12 1 24 0 27 6C34 4 40 8 38 14H2C0 14 0 13 0 12Z"/>` +
  `<path d="M150 26C150 21 156 20 159 22C162 16 173 17 175 22C181 21 186 24 184 28H152C150 28 150 27 150 26Z"/></g>` +
  `<path id="si-overcast" d="M-20 0H440V22C420 30 400 20 380 26C350 34 330 22 300 27C270 33 250 20 220 26C190 32 170 20 140 27C110 33 90 21 60 27C30 32 0 22 -20 26Z"/>` +
  `<path id="si-flakes" d="${flakes}"/>`;
