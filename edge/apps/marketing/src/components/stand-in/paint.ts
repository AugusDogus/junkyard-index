export interface Paint {
  readonly name: string;
  readonly fill: string;
  /** Dark paint needs light door lines, light paint needs dark ones. */
  readonly dark: boolean;
}

const paint = (name: string, fill: string, dark = true): Paint => ({ name, fill, dark });

const white = paint("white", "#fbfbf9", false);
const silver = paint("silver", "#c3c8cb", false);
const gray = paint("gray", "#888e93");
const charcoal = paint("charcoal", "#565b60");
const black = paint("black", "#2f3236");
const blue = paint("blue", "#4a719b");
const darkBlue = paint("dark blue", "#2f4a6d");
const teal = paint("teal", "#3f7f82");
const red = paint("red", "#b2473f");
const maroon = paint("maroon", "#74323a");
const orange = paint("orange", "#cb7a3e");
const yellow = paint("yellow", "#dcb94e", false);
const gold = paint("gold", "#c2a469", false);
const tan = paint("tan", "#cfbd9e", false);
const bronze = paint("bronze", "#94714b");
const brown = paint("brown", "#77583f");
const green = paint("green", "#4f755a");
const purple = paint("purple", "#6b5782");
const pink = paint("pink", "#cf97a1", false);

const words = (...groups: readonly (readonly [Paint, string])[]): ReadonlyMap<string, Paint> =>
  new Map(groups.flatMap(([color, names]) => names.split(" ").map((name) => [name, color])));

/** Words that are a color by themselves, with the short forms and typos yards use. */
const plain = words(
  [white, "white wht ivory"],
  [silver, "silver sliver"],
  [gray, "gray grey gry"],
  [charcoal, "charcoal charcoaal gunmetal"],
  [black, "black blk"],
  [blue, "blue blu"],
  [teal, "teal turquoise aqua"],
  [red, "red"],
  [maroon, "maroon mar burgundy burgandy"],
  [orange, "orange"],
  [yellow, "yellow"],
  [gold, "gold"],
  [tan, "tan beige cream taupe"],
  [bronze, "bronze"],
  [brown, "brown bro"],
  [green, "green lime"],
  [purple, "purple violet"],
  [pink, "pink"],
);

/** Words in factory color names. A plain color wins: "Titanium Silver", "Black Sand Pearl". */
const named = words(
  [darkBlue, "navy blueprint"],
  [charcoal, "graphite gun granite"],
  [gray, "titanium magnetic steel iridium smoke"],
  [silver, "pewter aluminum platinum billet"],
  [tan, "champagne sand almond"],
  [maroon, "wine plum rosewood cranberry"],
  [bronze, "copper"],
  [gold, "mustard"],
  [black, "obsidian ebony onyx raven caviar"],
  [white, "alpinweiss bianco"],
);

const darkens = /\b(?:dark|drk|dk|navy|midnight|midnite|graphite|charcoal)\b/u;

/** The paint to use for a yard's color text, or null when it names no color we know. */
export function paintFor(color: string | null | undefined): Paint | null {
  const text = color?.trim().toLowerCase() ?? "";
  const spoken = text.match(/[a-z]+/gu) ?? [];

  // "Pearl" is a finish in "Crystal Black Pearl", and white only when it is all there is.
  if (spoken.length === 1 && spoken[0] === "pearl") return white;

  const first = (colors: ReadonlyMap<string, Paint>) =>
    spoken.map((word) => colors.get(word)).find((found) => found !== undefined);

  const found = first(plain) ?? first(named) ?? null;

  if (!darkens.test(text)) return found;

  if (found === blue) return darkBlue;

  return found === gray ? charcoal : found;
}
