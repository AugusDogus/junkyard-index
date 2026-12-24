import { Effect } from "effect";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import type { UrgiisOptions } from "./urgiis-connector";
import { streamUrgiisRun, type UrgiisRunResult } from "./urgiis-run";
import { UrgiisRunCursor } from "./urgiis-run-cursor";
import type { UrgiisCensusSeed } from "./urgiis-census-seeds";
import type { UrgiisTenant } from "./urgiis-tenant";
import type { CanonicalVehicle } from "./types";

/** Small synthetic URG yards, one origin each, for tests over several tenants. */
export function fixtureTenant(code: string): UrgiisTenant {
  return {
    code,
    origin: `https://${code}.example.com`,
    urgid: "AA01",
    pathStyle: "parts",
    makesPath: "/parts/makes/",
    arrivalsPath: "/recent-arrivals/",
    ownerPath: "/",
    ownerClaims: ["Test Yard", "123 Main St"],
    cookie: null,
    pacingMs: 2200,
    requestTimeoutMs: 40_000,
    minimumInventory: 1,
    photoCodes: ["aa01"],
    skipBlankVin: false,
    placeholderStocks: [],
    attribution: { kind: "site" },
    yard: {
      source: "urgiis",
      code,
      name: `Yard ${code}`,
      operator: "Test Yard",
      address: "123 Main St",
      city: "Test City",
      state: "MA",
      postalCode: "01001",
      lat: 42,
      lng: -71,
      phone: null,
      email: null,
      websiteUrl: `https://${code}.example.com/`,
    },
  };
}

const MODELS = ["ILX", "MDX", "RDX", "TLX"];
/** Requests of one full census: owner, makes, arrivals, menu, every model,
 * then owner, makes and menu again. */
export const FIXTURE_CENSUS_REQUESTS = MODELS.length + 7;
export const isModelRead = (url: string) =>
  MODELS.some((model) => url.endsWith(`/parts/ACURA/${model}/`));

const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
/** A distinct VIN with a valid check digit for each yard's model. */
function vin(tenant: UrgiisTenant, model: number) {
  const yard = [...tenant.code].reduce((n, c) => n * 31 + c.charCodeAt(0), 7);
  const serial = String((yard % 99_999) * 10 + model).padStart(6, "0");
  const body = `19UDE2F70GA${serial}`;
  const sum = [...body].reduce((total, char, i) => {
    const letter = "ABCDEFGHJKLMNPRSTUVWXYZ".indexOf(char);
    const value =
      letter < 0 ? Number(char) : Number("12345678123457923456789"[letter]);
    return total + value * (VIN_WEIGHTS[i] ?? 0);
  }, 0);
  const check = sum % 11 === 10 ? "X" : String(sum % 11);
  return body.slice(0, 8) + check + body.slice(9);
}
const document = (body: string) =>
  `<html><head><title>Recent Arrivals</title></head><body><script>var urgid = 'AA01';</script>Test Yard 123 Main St<div id="iiscont">${body}</div></body></html>`;
const link = (path: string, label: string, count: number) =>
  `<a href="${path}">${label}<span class="badge">${count}</span></a>`;

export interface FixtureCard {
  tenant: UrgiisTenant;
  /** Which of the tenant's VINs. */
  vin: number;
  stock: string;
}
/** The page a fixture yard serves at `url`. `extra` cards follow its own car
 * on the first model page. */
export function fixturePage(
  url: string,
  tenant: UrgiisTenant,
  extra: readonly FixtureCard[] = [],
): string {
  const path = new URL(url).pathname;
  if (path === "/") return document("");
  if (path === "/parts/makes/")
    return document(
      `<div class="iisMakesMenu">${link("/parts/ACURA", "ACURA", MODELS.length)}</div>`,
    );
  if (path === "/recent-arrivals/")
    return document("No Results Found. Try Browsing Our Parts Or Search Again");
  if (path === "/parts/ACURA")
    return document(
      `<div id="menumodellist">${MODELS.map((m) => link(`/parts/ACURA/${m}/`, m, 1)).join("")}</div>`,
    );
  const index = MODELS.findIndex((m) => path === `/parts/ACURA/${m}/`);
  const model = MODELS[index];
  if (!model) throw new Error("Unexpected fixture request " + url);
  const cards = [
    { tenant, vin: index, stock: `S${index}` },
    ...(index === 0 ? extra : []),
  ].map(
    ({ tenant: owner, vin: car, stock }) =>
      `<div class="card-price"><div class="card-img"><img src="https://da8h1v3w8q6n5.cloudfront.net/aa01/images/${stock}/a.jpg"></div><div class="car-details"><b>Stock:</b>${stock}<br><b>Year:</b>2016<br><b>Make/Model:</b>ACURA ${model}<br><b>VIN:</b>${vin(owner, car)}<br></div><a href="/parts/ACURA/${model}/${stock}/2016">See Parts</a></div>`,
  );
  return document(`<div class="card-deck">${cards.join("")}</div>`);
}

/** Runs a whole census through serialized checkpoints and stored state. */
export async function crawlFixtures(options: {
  tenants: readonly UrgiisTenant[];
  store: IngestionSnapshotStore;
  now: number;
  previous?: unknown;
  seeds?: ReadonlyMap<string, UrgiisCensusSeed>;
  /** A saved checkpoint to continue instead of starting a run. */
  resume?: unknown;
  readPage?: UrgiisOptions<never, never>["readPage"];
  /** Sees each chunk, with the cursor it started from. */
  onChunk?: (result: UrgiisRunResult, before: UrgiisRunCursor) => void;
}) {
  const { tenants, store, now } = options;
  const reads: string[] = [];
  const warnings: string[] = [];
  const vehicles: CanonicalVehicle[] = [];
  let cursor = UrgiisRunCursor.parse(
    options.resume ?? UrgiisRunCursor.initial(tenants),
    tenants,
  );
  for (let chunk = 0; cursor.phase !== "complete"; chunk++) {
    if (chunk > 500) throw new Error("Fixture census did not finish");
    const result = await Effect.runPromise(
      streamUrgiisRun({
        tenants,
        startCursor: cursor,
        previousCursor: options.previous,
        censusSeeds: options.seeds,
        now,
        loadCensus: async (path) => (await store.load(path)).checkpointState,
        maxPages: 3,
        readPage: (url, tenant) => {
          reads.push(url);
          return (
            options.readPage?.(url, tenant) ??
            Effect.sync(() => fixturePage(url, tenant))
          );
        },
        onBatch: (batch) => Effect.sync(() => void vehicles.push(...batch)),
      }),
    );
    if (result.status === "failed") throw new Error(result.errors.join("; "));
    warnings.push(...result.warnings);
    options.onChunk?.(result, cursor);
    const statePath = result.checkpointState
      ? await store.putCheckpointState({
          runId: "fixture",
          source: "urgiis",
          state: result.checkpointState,
        })
      : result.cursor.statePath;
    cursor = UrgiisRunCursor.fromWire(
      UrgiisRunCursor.serialize(
        UrgiisRunCursor.parse({ ...result.cursor, statePath }, tenants),
        tenants,
      ),
      tenants,
    );
  }
  return { cursor, reads, warnings, vehicles };
}
