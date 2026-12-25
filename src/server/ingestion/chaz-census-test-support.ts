import { expect } from "bun:test";
import { Effect } from "effect";
import {
  streamChazInventoryWithRequestGate,
  type ChazStreamResult,
} from "./chaz-connector";
import { ChazCursor } from "./chaz-cursor";
import { type ChazControl, type ChazRecord } from "./chaz-parser";
import {
  CHAZ_CONTACT,
  CHAZ_MAKES,
  CHAZ_ORIGIN,
  CHAZ_ROOT,
} from "./chaz-yard-metadata";
import {
  chazFixtureContact,
  chazFixtureDirectory,
  chazFixtureModelPage,
  chazFixtureNov18Graph,
  chazFixtureRoot,
} from "./chaz-test-fixtures";
import { MODEL_CENSUS_DAY_MS, ModelCensus } from "./model-census";

const originalFetch = globalThis.fetch;
export const restoreFetch = () => {
  globalThis.fetch = originalFetch;
};
export const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
// A run day that is a multiple of six. Chaz reads every model page on every
// run; slices (ModelCensus.slice) only pick a stable sixth of the Nov 18
// models as a fault set.
export const D = 6 * Math.floor(ModelCensus.day(Date.parse("2026-11-01")) / 6);
export const date = (day: number) =>
  new Date(day * MODEL_CENSUS_DAY_MS).toISOString().slice(0, 10);
const make: ChazControl = { path: "/parts/ACURA", label: "ACURA", count: 0 };
export const label = (i: number) => "M" + i;
export const record = (
  model: number,
  n: number,
  entered: string | null = null,
): ChazRecord => [
  "1HGCM82633A" + String(model * 1000 + n).padStart(6, "0"),
  "2003",
  "ACURA " + label(model),
  "ST" + model + "-" + n,
  `/parts/ACURA/${label(model)}/ST${model}-${n}/2003`,
  null,
  entered,
];
export const donors = (model: number, n = 40) =>
  Array.from({ length: n }, (_, i) => record(model, i + 1));
export const ids = (n: number) => Array.from({ length: n }, (_, i) => i);
/** The census key chazCensusControls builds for a fixture model. */
export const key = (model: number) =>
  JSON.stringify([
    make.path,
    make.label,
    `/parts/ACURA/${label(model)}/`,
    label(model),
  ]);
/** Expected reads on an incremental run: the explicit reasons, and `daily`
 * for every other model, since Chaz never carries a model page. */
export const reads = (
  models: readonly number[],
  reasons: ReadonlyArray<readonly [number, string]>,
) => {
  const expected = new Map<number, string>(reasons);
  for (const model of models)
    if (!expected.has(model)) expected.set(model, "daily");
  return new Map([...expected].sort(([a], [b]) => a - b));
};
/** The run summary for `expected`, with reasons in model order as planned. */
export const summary = (
  total: number,
  expected: ReadonlyMap<number, string>,
) => {
  const counts = new Map<string, number>();
  for (const reason of expected.values())
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  const reasons = [...counts].map(([reason, n]) => `${reason} ${n}`);
  return `Chaz Read ${expected.size} of ${total} model pages${reasons.length ? ` (${reasons.join(", ")})` : ""}; carried ${total - expected.size}.`;
};

/** Twelve models with 40 donors each (above the 354 floor); `rows` and the
 * arrival cards can change between runs. `urls` is the request log of the
 * runs this yard already served. */
export function yard(urls: string[] = []) {
  const rows = new Map(Array.from({ length: 12 }, (_, i) => [i, donors(i)]));
  // Arrivals always list at least one card; this old donor is already on M0.
  let arrivals: ChazRecord[] = [record(0, 1, date(D - 20))];
  // Models whose page answers with an explicit empty result while the menu
  // badge still counts its donors: on every request (`outages`, like the dead
  // `&` routes) or only on the next one (`blips`).
  const outages = new Set<number>();
  const blips = new Set<number>();
  // Cards a model page lists beyond its badge (placeholder or surplus rows).
  const surplus = new Map<number, number>();
  const models = () =>
    [...rows].map(
      ([i, list]): ChazControl => ({
        path: `/parts/ACURA/${label(i)}/`,
        label: label(i),
        count: list.length - (surplus.get(i) ?? 0),
      }),
    );
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      urls.push(url);
      const total = models().reduce((n, m) => n + m.count, 0);
      const model = /\/parts\/ACURA\/M(\d+)\/$/.exec(url);
      const blip = model !== null && blips.delete(Number(model[1]));
      const body =
        url === CHAZ_CONTACT
          ? chazFixtureContact
          : url === CHAZ_ROOT
            ? chazFixtureRoot(arrivals)
            : url === CHAZ_MAKES
              ? chazFixtureDirectory([{ ...make, count: total }], "makes")
              : url === CHAZ_ORIGIN + make.path
                ? chazFixtureDirectory(models(), "models")
                : model
                  ? chazFixtureModelPage(
                      blip || outages.has(Number(model[1]))
                        ? []
                        : (rows.get(Number(model[1])) ?? []),
                      `Used ACURA ${label(Number(model[1]))}`,
                    )
                  : undefined;
      if (body === undefined) throw new Error("Unexpected request " + url);
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  return {
    rows,
    urls,
    outages,
    blips,
    surplus,
    arrivals: () => arrivals,
    setArrivals: (next: ChazRecord[]) => {
      arrivals = next;
    },
  };
}

/** One full run on `day`, seeded by the previous terminal cursor. */
export async function census(
  native: { urls: readonly string[] },
  day: number,
  previousCursor: unknown,
) {
  const before = native.urls.length;
  let cursor: ChazCursor = ChazCursor.initial;
  const vins: string[] = [];
  const warnings: string[] = [];
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamChazInventoryWithRequestGate(
        {
          startCursor: cursor,
          // Only the first chunk may adopt a census; later chunks must not.
          previousCursor,
          now: () => day * MODEL_CENSUS_DAY_MS + 7 * 60 * 60 * 1000,
          maxPages: 3,
          onBatch: (batch) =>
            Effect.sync(() => {
              vins.push(...batch.map((v) => v.vin));
            }),
        },
        gate,
      ),
    );
    warnings.push(...result.warnings);
    cursor = ChazCursor.parse(ChazCursor.serialize(result.cursor));
  }
  const models = native.urls
    .slice(before)
    .flatMap((url) => /\/parts\/ACURA\/M(\d+)\/$/.exec(url)?.[1] ?? [])
    .map(Number);
  return {
    terminal: JSON.parse(ChazCursor.serialize(cursor)) as unknown,
    requests: native.urls.length - before,
    models,
    vins: vins.sort(),
    warnings,
  };
}

/** Healthy daily runs of one unmodified yard from day D on, each made once per
 * test file and only when a test first asks for its day. `open` installs an
 * unmodified yard that already served `urls`. A caller gets its own copies of
 * the runs and its own yard, so no test can change what another one sees. */
function healthyRuns<Native extends { urls: string[] }>(
  open: (urls: string[]) => Native,
) {
  type Day = { run: Awaited<ReturnType<typeof census>>; urls: string[] };
  const days = new Map<number, Promise<Day>>();
  const runDay = (day: number): Promise<Day> => {
    const made =
      days.get(day) ??
      (async () => {
        const last = day > D ? await runDay(day - 1) : null;
        const native = open([...(last?.urls ?? [])]);
        const run = await census(native, day, last?.run.terminal ?? null);
        return { run, urls: native.urls };
      })();
    days.set(day, made);
    return made;
  };
  /** The cold run on D, the daily runs after it through `through`, the last
   * of all these runs, and the yard as they left it. */
  return async (through: number) => {
    const cold = structuredClone((await runDay(D)).run);
    const daily: Day["run"][] = [];
    for (let day = D + 1; day <= through; day++)
      daily.push(structuredClone((await runDay(day)).run));
    const native = open([...(await runDay(through)).urls]);
    return { native, cold, daily, last: daily.at(-1) ?? cold };
  };
}
export const healthyYard = healthyRuns(yard);

/** Every model donor plus arrival-only donors, as the union publishes them. */
export const allVins = (native: ReturnType<typeof yard>) =>
  [
    ...new Set(
      [...native.rows.values(), native.arrivals()].flat().map((r) => r[0]),
    ),
  ].sort();

/** One run on `day` that is expected to fail; resolves to the callbacks it
 * made before failing. */
export async function failing(
  day: number,
  previousCursor: unknown,
  message: string,
) {
  let callbacks = 0;
  const callback = () =>
    Effect.sync(() => {
      callbacks++;
    });
  await expect(
    (async () => {
      let cursor: ChazCursor = ChazCursor.initial;
      while (cursor.phase !== "complete") {
        const result: ChazStreamResult = await Effect.runPromise(
          streamChazInventoryWithRequestGate(
            {
              startCursor: cursor,
              previousCursor,
              now: () => day * MODEL_CENSUS_DAY_MS,
              onBatch: callback,
              onYards: callback,
            },
            gate,
          ),
        );
        cursor = result.cursor;
      }
    })(),
  ).rejects.toThrow(message);
  return callbacks;
}

/** The Nov 18 production graph with one fresh donor per badge count on each
 * model page, except the dead `&` routes, which answer with their explicit
 * empty page as they did that day. Models in `cut` list only their first donor
 * while their menus keep their counts. `urls` is the request log of the runs
 * this yard already served. */
function nov18Yard(urls: string[] = []) {
  const cut = new Set<string>();
  let serial = 0;
  const makes = chazFixtureNov18Graph.map(({ models, ...make }) => ({
    make,
    models: models.map((model) => ({
      model,
      key: JSON.stringify([make.path, make.label, model.path, model.label]),
      records: model.label.includes("&")
        ? []
        : Array.from({ length: model.count }, (): ChazRecord => {
            const stock = "N" + ++serial;
            return [
              "1HGCM82633B" + String(serial).padStart(6, "0"),
              "2003",
              make.label + " " + model.label,
              stock,
              model.path + stock + "/2003",
              null,
              null,
            ];
          }),
    })),
  }));
  const pages = new Map<string, string>([
    [CHAZ_CONTACT, chazFixtureContact],
    [
      CHAZ_MAKES,
      chazFixtureDirectory(
        makes.map(({ make }) => make),
        "makes",
      ),
    ],
    ...makes.map(({ make, models }): [string, string] => [
      CHAZ_ORIGIN + make.path,
      chazFixtureDirectory(
        models.map(({ model }) => model),
        "models",
      ),
    ]),
  ]);
  const models = makes.flatMap(({ make, models }) =>
    models.map((value) => ({ make, ...value })),
  );
  const first = models[0]?.records[0];
  if (!first) throw new Error("Expected a donor on the first Nov 18 model");
  // Arrivals always list at least one card; this old one is on a model page.
  const [vin, year, title, stock, destination, image] = first;
  const arrival: ChazRecord = [
    vin,
    year,
    title,
    stock,
    destination,
    image,
    date(D - 20),
  ];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      urls.push(url);
      const model = models.find((m) => CHAZ_ORIGIN + m.model.path === url);
      const body =
        url === CHAZ_ROOT
          ? chazFixtureRoot([arrival])
          : model
            ? chazFixtureModelPage(
                cut.has(model.key) ? model.records.slice(0, 1) : model.records,
                `Used ${model.make.label} ${model.model.label}`.replaceAll(
                  "&",
                  "-and",
                ),
              )
            : pages.get(url);
      if (body === undefined) throw new Error("Unexpected request " + url);
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  return { urls, cut, models };
}
export const healthyNov18Yard = healthyRuns(nov18Yard);
