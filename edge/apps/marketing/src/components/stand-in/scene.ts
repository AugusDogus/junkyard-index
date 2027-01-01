import type { FenceName, HorizonName, LandmarkName, PropName } from "./scene-art.ts";
import { mix, seedOf } from "./seed.ts";

export { seedOf };

const regions: Readonly<Record<Exclude<HorizonName, "plains">, string>> = {
  mesa: "AZ NM UT NV",
  peaks: "CO WY MT ID WA OR AK BC AB",
  palms: "FL HI CA LA PR",
  pines: "ME NH VT NY MI WI MN ON NB NS NL QC PE MA",
  hills: "PA WV VA KY TN NC SC GA AL AR MO MD NJ CT RI DE MS",
};

const has = (list: string, code: string) => code !== "" && list.split(" ").includes(code);

/** The country behind the fence, by state or province. */
function horizonFor(state: string): HorizonName {
  const code = state.trim().toUpperCase();

  for (const name of ["mesa", "peaks", "palms", "pines", "hills"] as const)
    if (has(regions[name], code)) return name;

  return "plains";
}

export type Season = "spring" | "summer" | "autumn" | "winter" | "snow";

/** Months (0 is January) when snow on the ground is ordinary where the yards are. */
const snowMonths: readonly (readonly [states: string, months: readonly number[]])[] = [
  ["AK MB NB NL ON PE QC SK YT NT", [10, 11, 0, 1, 2]],
  ["AB CO ID ME MI MN MT ND NH NS SD VT WI WY", [11, 0, 1, 2]],
  ["CT IA IL IN MA NE NJ NY OH PA RI UT", [11, 0, 1]],
  ["DC DE KS KY MD MO VA WV", [0, 1]],
];

/** Where winter stays green. */
const mild = "AL AZ CA FL GA HI LA MS PR SC TX";

/**
 * The season a car arrived in. Snow lies only where and when it usually snows, and on some of
 * those cars, so a December yard is not one white wall. Without a date there is never snow.
 */
export function seasonFor(arrival: string | null, state: string, seed: number): Season {
  const code = state.trim().toUpperCase();
  const at = arrival === null ? NaN : Date.parse(arrival);
  const month = Number.isNaN(at) ? 3 + (mix(seed, 20) % 8) : new Date(at).getUTCMonth();

  if (
    !Number.isNaN(at) &&
    mix(seed, 21) % 5 < 3 &&
    snowMonths.some(([states, months]) => has(states, code) && months.includes(month))
  )
    return "snow";

  if (month >= 2 && month <= 4) return "spring";

  if (month >= 5 && month <= 7) return "summer";

  if (has(mild, code)) return month >= 8 && month <= 10 ? "summer" : "spring";

  return month >= 8 && month <= 10 ? "autumn" : "winter";
}

const cast: readonly PropName[] = [
  "tower",
  "tree",
  "crane",
  "pole",
  "pair",
  "loader",
  "wires",
  "shed",
  "tank",
];

const landmarks: readonly LandmarkName[] = ["weeds", "gate", "weeds", "barrels", "weeds", "blocks"];
const fences: readonly FenceName[] = ["metal", "plank", "block", "chain", "sheet"];
const SLOT = 124;
const SLOTS = 14;

interface Placed<Name> {
  readonly name: Name;
  readonly x: number;
}

export interface YardPlace {
  readonly fence: FenceName;
  readonly tint: number;
  readonly horizon: HorizonName;
  /** What stands behind the fence, along one long view of the yard. */
  readonly behind: readonly Placed<PropName>[];
  /** What stands along its foot. */
  readonly foot: readonly Placed<LandmarkName>[];
}

/**
 * A yard keeps one fence, one landscape and four kinds of things plus its stacked cars. Every car
 * there is seen from another spot along that same fence.
 */
export function yardPlace(yard: string, state: string): YardPlace {
  const seed = seedOf(yard);
  const horizon = horizonFor(state);
  const bare = horizon === "mesa" || horizon === "palms";
  const first = mix(seed, 0) % cast.length;
  const own = [0, 2, 4, 7].map((step) => cast[(first + step) % cast.length] ?? "tower");
  const slots = Array.from({ length: SLOTS }, (_, slot) => slot);

  return {
    fence: fences[mix(seed, 40) % fences.length] ?? "metal",
    tint: mix(seed, 41) % 4,
    horizon,
    behind: slots.map((slot) => {
      const picked =
        slot % 4 === 1
          ? "stack"
          : (own[(slot + (mix(seed, 10 + slot) % 2)) % own.length] ?? "stack");

      return {
        name: bare && picked === "tree" ? "pole" : picked,
        x: slot * SLOT + (mix(seed, 60 + slot) % 30),
      };
    }),
    foot: slots.map((slot) => ({
      name: landmarks[mix(seed, 80 + slot) % landmarks.length] ?? "weeds",
      x: slot * SLOT + (mix(seed, 100 + slot) % 60),
    })),
  };
}

export interface View {
  /** Where along the yard the picture is taken. */
  readonly pan: number;
  /** Morning, noon, afternoon or dusk. */
  readonly time: number;
  readonly sky: "clear" | "clouds" | "overcast" | "snowfall";
  readonly season: Season;
  readonly right: boolean;
  readonly scale: number;
  readonly center: number;
  readonly ground: number;
}

export function viewFor(car: string, state: string, arrival: string | null): View {
  const seed = seedOf(car);
  const season = seasonFor(arrival, state, seed);
  const weather = mix(seed, 3) % 7;
  const near = (mix(seed, 5) % 5) / 4;

  return {
    pan: mix(seed, 1) % (SLOT * (SLOTS - 4)),
    time: mix(seed, 2) % 4,
    sky:
      season === "snow" && weather < 2
        ? "snowfall"
        : weather < 3
          ? "clear"
          : weather < 6
            ? "clouds"
            : "overcast",
    season,
    right: mix(seed, 4) % 2 === 1,
    scale: 0.86 + near * 0.18,
    center: 188 + (mix(seed, 6) % 25),
    ground: 160 + near * 10,
  };
}
