import { Effect } from "effect";
import {
  streamNorthwestInventoryWithRequestGate,
  type NorthwestStreamResult,
} from "./northwest-connector";
import { NorthwestCursor } from "./northwest-cursor";
import {
  NORTHWEST_MAKES,
  NORTHWEST_ORIGIN,
  NORTHWEST_ROOT,
} from "./northwest-yard-metadata";
import { MODEL_CENSUS_DAY_MS } from "./model-census";
import { sharedRun } from "./shared-run-test-support";

export const originalFetch = globalThis.fetch;
export const restoreFetch = () => {
  globalThis.fetch = originalFetch;
};
export const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
export const MAKE = "/parts/ACURA";
const envelope = (content: string) =>
  `<!doctype html><html><head><script>var urgid = 'AK01'; var iisHomeUrl = 'northwestautoparts.com';</script></head><body>${content}<footer>Northwest Auto Parts 5700 Camelot Drive Anchorage, AK 99504 907-333-6531</footer></body></html>`;
export const vin = (model: number, n: number) =>
  "1HGCM82633A" + String(model * 1000 + n).padStart(6, "0");
export const donors = (model: number, n = 200) =>
  Array.from({ length: n }, (_, i) => vin(model, i + 1));

/** Twelve ACURA models with 200 donors each (above the 2,229 floor). Rows,
 * labels and badge overrides can be edited between runs. `urls` is the request
 * log of the runs this yard already served. */
export function yard(urls: string[] = []) {
  const rows = new Map(Array.from({ length: 12 }, (_, i) => [i, donors(i)]));
  const labels = new Map<number, string>();
  const badges = new Map<number, number>();
  // Models whose page renders the native empty result while the menus still
  // count their donors.
  const broken = new Set<number>();
  const label = (i: number) => labels.get(i) ?? "M" + i;
  const directory = (
    controls: { path: string; label: string; count: number }[],
  ) =>
    envelope(
      controls
        .map(
          (c) =>
            `<a class="iis-center-block" href="${NORTHWEST_ORIGIN + c.path}">${c.label} <span class="badge">${c.count}</span></a>`,
        )
        .join(""),
    );
  const modelPage = (i: number) => {
    const leaf = label(i);
    return envelope(
      `<h1>Used ACURA ${leaf} Parts</h1>` +
        (broken.has(i)
          ? "<h3>No Results Found. Try Browsing Our Parts Or Search Again</h3>"
          : "") +
        (broken.has(i) ? [] : (rows.get(i) ?? []))
          .map((v, n) => {
            const stock = `ST${i}-${n}`;
            return `<div class="card card-price"><div class="car-details"><b>Stock:</b> ${stock}<br><b>Year:</b> 2010<br><b>Make/Model:</b> ACURA ${leaf}<br><b>Vin:</b> ${v}<br></div><a href="${NORTHWEST_ORIGIN}/parts/ACURA/M${i}/${stock}/2010">See Parts</a></div>`;
          })
          .join(""),
    );
  };
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      urls.push(url);
      // The make menu agrees with its model menu, badge overrides included.
      const total = [...rows].reduce(
        (n, [i, list]) => n + (badges.get(i) ?? list.length),
        0,
      );
      const model = /\/parts\/ACURA\/M(\d+)\/$/.exec(url);
      const body =
        url === NORTHWEST_ROOT
          ? envelope(`<a href="${NORTHWEST_MAKES}">Parts</a>`)
          : url === NORTHWEST_MAKES
            ? directory([{ path: MAKE, label: "ACURA", count: total }])
            : url === NORTHWEST_ORIGIN + MAKE
              ? directory(
                  [...rows].map(([i, list]) => ({
                    path: `${MAKE}/M${i}/`,
                    label: label(i),
                    count: badges.get(i) ?? list.length,
                  })),
                )
              : model
                ? modelPage(Number(model[1]))
                : undefined;
      if (body === undefined) throw new Error("Unexpected request " + url);
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  return { rows, labels, badges, broken, urls };
}

/** One full run on `day`, seeded by the previous terminal cursor. */
export async function census(
  native: ReturnType<typeof yard>,
  day: number,
  previousCursor: unknown,
) {
  const before = native.urls.length;
  let cursor: NorthwestCursor = NorthwestCursor.initial;
  const vins: string[] = [];
  const warnings: string[] = [];
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamNorthwestInventoryWithRequestGate(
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
    cursor = NorthwestCursor.parse(NorthwestCursor.serialize(result.cursor));
  }
  const models = modelReads(native, before);
  const terminal: unknown = JSON.parse(NorthwestCursor.serialize(cursor));
  return {
    terminal,
    requests: native.urls.length - before,
    models,
    vins: vins.sort(),
    warnings,
  };
}

const coldRun = sharedRun(async () => {
  const native = yard();
  return { cold: await census(native, 600, null), urls: native.urls };
});

/** An unmodified yard after its cold run on day 600. The run is made once per
 * test file; the yard and the run are the caller's own. */
export async function coldStart() {
  const { cold, urls } = await coldRun();
  return { native: yard(urls), cold };
}

/** A yard whose model 3 badge promises one more donor than its page lists. */
function shortYard(urls: string[] = []) {
  const native = yard(urls);
  native.badges.set(3, 201);
  return native;
}
const shortRun = sharedRun(async () => {
  const native = shortYard();
  const cold = await census(native, 600, null);
  const confirming = await census(native, 601, cold.terminal);
  return { cold, confirming, urls: native.urls };
});

/** A short yard after its cold run on day 600 and its first incremental run on
 * day 601, made once per test file like `coldStart`. */
export async function shortStart() {
  const { cold, confirming, urls } = await shortRun();
  return { native: shortYard(urls), cold, confirming };
}

export const allVins = (native: ReturnType<typeof yard>) =>
  [...native.rows.values()].flat().sort();

/** The census key the connector builds for fixture model `i` under `label`. */
export const censusKey = (i: number, label = "M" + i) =>
  JSON.stringify([MAKE, "ACURA", `${MAKE}/M${i}/`, label]);

export const every = Array.from({ length: 12 }, (_, i) => i);

/** Read days of every model in a terminal census, in published order. */
export const readDays = (terminal: unknown) => {
  const parsed = NorthwestCursor.parse(JSON.stringify(terminal));
  if (parsed.phase !== "complete" || !parsed.census)
    throw new Error("Expected a terminal census");
  return parsed.census.models.map((m) => m.readDay);
};

/** Expected run summary for read reasons listed in published model order. */
export function summary(total: number, reasons: readonly string[]) {
  const counts = new Map<string, number>();
  for (const reason of reasons)
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  const parts = [...counts].map(([reason, n]) => `${reason} ${n}`);
  return `Northwest Read ${reasons.length} of ${total} model pages${parts.length ? ` (${parts.join(", ")})` : ""}; carried ${total - reasons.length}.`;
}

/** Runs every chunk of one census from a fresh cursor, counting publish
 * callbacks, and returns the completed result or the run's failure. */
export async function guardedRun(
  day: number,
  previousCursor: unknown,
  published: { callbacks: number },
) {
  let cursor: NorthwestCursor = NorthwestCursor.initial;
  for (;;) {
    const result: NorthwestStreamResult = await Effect.runPromise(
      streamNorthwestInventoryWithRequestGate(
        {
          startCursor: cursor,
          previousCursor,
          now: () => day * MODEL_CENSUS_DAY_MS,
          maxPages: 8,
          onBatch: () => Effect.sync(() => void published.callbacks++),
          onYards: () => Effect.sync(() => void published.callbacks++),
        },
        gate,
      ),
    );
    if (result.status === "complete") return result;
    cursor = result.cursor;
  }
}

/** Fixture model pages requested since `from`, in request order. */
export const modelReads = (native: ReturnType<typeof yard>, from: number) =>
  native.urls
    .slice(from)
    .flatMap((url) => /\/parts\/ACURA\/M(\d+)\/$/.exec(url)?.[1] ?? [])
    .map(Number);
