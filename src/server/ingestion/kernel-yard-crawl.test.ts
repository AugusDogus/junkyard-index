import { expect, test } from "bun:test";
import { Clock, Duration, Effect } from "effect";
import type { BoatReader } from "./boat-reader";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { KernelUsageStoreContext } from "./kernel-usage-store";
import { kernelYardReader, KernelYardState } from "./kernel-yard-reader";
import { ProviderChunkClock } from "./provider-chunk-clock";
import type { CanonicalVehicle } from "./types";
import { readUrgiisPage } from "./urgiis-client";
import { streamUrgiisRun } from "./urgiis-run";
import { UrgiisRunCursor } from "./urgiis-run-cursor";
import type { UrgiisTenant } from "./urgiis-tenant";
import { fixturePage, fixtureTenant } from "./urgiis-tenant-test-fixtures";

/** Whole runs of the production crawl code over fake yards: "k" yards behind a
 * fake Kernel, "h" yards read directly. */
const NIGHT = Date.UTC(2026, 11, 31, 4);
const DAY = 86_400_000;
const yard = (code: string): UrgiisTenant => ({
  ...fixtureTenant(code),
  pacingMs: 0,
  requestTimeoutMs: 120_000,
  ...(code.startsWith("k") ? { transport: "boat" as const } : {}),
});
const yards = (...codes: string[]) => codes.map(yard);
const HEALTHY = ["h1", "h2", "h3", "h4"];
const BLOCKED = ["k1", "k2", "k3", "k4"];

type Answer =
  | { readonly status: number; readonly body: string }
  | "fail"
  | "check";
interface Site {
  /** HTTP status of the nth browser create. */
  readonly create?: (now: number) => number;
  /** The nth load of a yard's makes page. */
  readonly open?: (landing: string, n: number) => number | "check";
  /** The nth read of a page. */
  readonly page?: (url: string, n: number) => Answer;
}

const tenantOf = (tenants: readonly UrgiisTenant[], url: string) => {
  const tenant = tenants.find((t) => url.startsWith(t.origin + "/"));
  if (!tenant) throw new Error("No fake yard serves " + url);
  return tenant;
};
/** A yard's page: its first model lists four cars, each with its own page. */
const servedBy = (tenants: readonly UrgiisTenant[]) => (url: string) => {
  const tenant = tenantOf(tenants, url);
  const car = /\/parts\/ACURA\/\w+\/(\w+)\/(\d+)$/.exec(url);
  if (car)
    return `<html><head><title>x</title></head><body><script>var urgid = 'AA01';</script><div id="iiscont"><input name="stockno" value="${car[1]}"><input name="yearin" value="${car[2]}"></div></body></html>`;
  return fixturePage(
    url,
    tenant,
    [20, 21, 22].map((vin) => ({ tenant, vin, stock: "X" + vin })),
  );
};
const CARS = 7;

function counter() {
  const seen = new Map<string, number>();
  return (key: string) => {
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return n;
  };
}

/** Runs one night from the first chunk to the last, as the Worker does: a chunk
 * that only waited is sent again five minutes later. */
async function night(options: {
  readonly tenants: readonly UrgiisTenant[];
  readonly site?: Site;
  readonly spent?: (chunk: number) => string | null;
  /** The Worker could not read or save the ledger. */
  readonly ledgerDown?: boolean;
  /** Chunks read through a stand-in for the Boat reader instead. */
  readonly boat?: (chunk: number) => boolean;
  readonly store?: IngestionSnapshotStore;
  readonly previous?: unknown;
  readonly at?: number;
}) {
  const { tenants, site = {} } = options;
  const serve = servedBy(tenants);
  const store = options.store ?? IngestionSnapshotStore.memory();
  const start = options.at ?? NIGHT;
  const clock = { now: start };
  const opens = counter();
  const reads = counter();
  let browsers = 0;
  const kernel = async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (path === "/browsers") {
      const status = site.create?.(clock.now - start) ?? 200;
      return status === 200
        ? Response.json({
            session_id: `b${++browsers}`,
            cdp_ws_url: "wss://kernel.test/",
          })
        : new Response(null, { status });
    }
    const request: unknown = JSON.parse(String(init.body));
    const code = String(Object(request).code);
    const landing = /page\.goto\("([^"]+)"/.exec(code)?.[1];
    if (landing !== undefined) {
      const answer = site.open?.(landing, opens(landing)) ?? 200;
      return Response.json({
        success: true,
        result:
          answer === "check"
            ? { status: 403, challenged: true }
            : { status: answer, challenged: false },
      });
    }
    const url = /\["(https:[^"]+)"/.exec(code)?.[1] ?? "";
    const answer = site.page?.(url, reads(url)) ?? {
      status: 200,
      body: serve(url),
    };
    if (answer === "fail") return Response.json({ success: false });
    const { status, body } =
      answer === "check" ? { status: 403, body: "" } : answer;
    return Response.json({
      success: true,
      result: {
        status,
        url,
        redirected: false,
        headers: {
          "content-type": "text/html",
          ...(answer === "check" ? { "cf-mitigated": "challenge" } : {}),
        },
        body,
      },
    });
  };
  const boat: BoatReader = {
    ready: async () => {},
    read: async (url) => ({
      status: 200,
      url,
      redirected: false,
      headers: new Headers({ "content-type": "text/html" }),
      body: new Response(serve(url)).body,
    }),
  };
  // Real time, without the crawl's own pauses between retries.
  const real = Clock.make();
  // A copy would lose the clock's own methods, and logging a warning needs them.
  const impatient: Clock.Clock = Object.assign(Object.create(real), {
    sleep: (duration: Duration.Duration) =>
      Duration.toMillis(duration) <= 20_000
        ? Effect.yieldNow()
        : real.sleep(duration),
  });
  const ledger = options.ledgerDown
    ? KernelUsageStoreContext.unreadable("R2 is down")
    : KernelUsageStoreContext.inMemory();
  const state = KernelYardState.create();
  const vehicles: CanonicalVehicle[] = [];
  let cursor = UrgiisRunCursor.initial(tenants);
  let waits = 0;
  let longestWait = 0;
  for (let chunk = 1; cursor.phase !== "complete"; chunk++) {
    if (chunk > 400) throw new Error("The night did not end");
    const kernelReader = kernelYardReader(
      {
        apiKey: "key",
        ledger,
        spent: async () => options.spent?.(chunk) ?? null,
      },
      {
        state,
        fetch: kernel,
        now: () => clock.now,
        sleep: async () => {},
        log: () => {},
      },
    );
    const reader = options.boat?.(chunk) ? boat : kernelReader;
    const result = await Effect.runPromise(
      streamUrgiisRun({
        tenants,
        startCursor: cursor,
        previousCursor: options.previous,
        now: start,
        loadCensus: async (path) => (await store.load(path)).checkpointState,
        maxPages: 3,
        readPage: (url, tenant) =>
          readUrgiisPage(
            url,
            tenant,
            tenant.transport === "boat"
              ? { kind: "boat", reader }
              : {
                  kind: "native",
                  document: async (target) =>
                    new Response(serve(target), {
                      headers: { "content-type": "text/html" },
                    }),
                },
          ),
        onBatch: (batch) => Effect.sync(() => void vehicles.push(...batch)),
      }).pipe(Effect.either, Effect.withClock(impatient)),
    );
    await kernelReader.settle();
    if (result._tag === "Left") {
      if (!ProviderChunkClock.isDeferral(result.left))
        throw new Error(result.left.message);
      longestWait = Math.max(longestWait, ++waits);
      clock.now += 5 * 60_000;
      continue;
    }
    waits = 0;
    clock.now += 20_000;
    const { checkpointState, cursor: next } = result.right;
    const statePath = checkpointState
      ? await store.putCheckpointState({
          runId: "night",
          source: "urgiis",
          state: checkpointState,
        })
      : next.statePath;
    cursor = UrgiisRunCursor.fromWire(
      UrgiisRunCursor.serialize(
        UrgiisRunCursor.parse({ ...next, statePath }, tenants),
        tenants,
      ),
      tenants,
    );
  }
  const accepted: Record<string, number> = {};
  const blocked: Record<string, string> = {};
  for (const done of cursor.completed)
    if ("accepted" in done) accepted[done.code] = done.accepted;
    else blocked[done.code] = done.blocked;
  const cars = (code: string) =>
    vehicles
      .filter((vehicle) => vehicle.locationCode === code)
      .map(({ vin }) => vin);
  return { cursor, accepted, blocked, vehicles, cars, longestWait, browsers };
}
const all = (codes: readonly string[]) =>
  Object.fromEntries(codes.map((code) => [code, CARS]));

test("a Kernel account that is busy all night never holds back the healthy yards", async () => {
  for (const order of [
    [...HEALTHY, ...BLOCKED],
    [...BLOCKED, ...HEALTHY],
  ]) {
    const out = await night({
      tenants: yards(...order),
      site: { create: () => 429 },
    });
    expect(out.accepted).toEqual(all(HEALTHY));
    expect(Object.keys(out.blocked).sort()).toEqual(BLOCKED);
    // The Worker drops a run's progress on its fifth pass in a row without any.
    expect(out.longestWait).toBeLessThanOrEqual(3);
    expect(BLOCKED.flatMap(out.cars)).toEqual([]);
  }
});

test("yards refused a browser for a few minutes are all read once there is room", async () => {
  const out = await night({
    tenants: yards(...BLOCKED),
    site: { create: (ms) => (ms < 4 * 60_000 ? 529 : 200) },
  });
  expect(out.longestWait).toBe(1);
  expect(out.accepted).toEqual(all(BLOCKED));
});

test("page failures spread over a night do not stop a yard", async () => {
  const failing = [
    "/",
    "/parts/makes/",
    "/recent-arrivals/",
    "/parts/ACURA",
    "/parts/ACURA/ILX/",
    "/parts/ACURA/MDX/",
    "/parts/ACURA/RDX/",
    "/parts/ACURA/TLX/",
  ];
  const tenants = yards("k1", "k2");
  const serve = servedBy(tenants);
  const out = await night({
    tenants,
    site: {
      page: (url, n) =>
        url.startsWith("https://k1.") &&
        n === 1 &&
        failing.includes(new URL(url).pathname)
          ? "fail"
          : { status: 200, body: serve(url) },
    },
  });
  expect(out.accepted).toEqual(all(["k1", "k2"]));
  expect(out.browsers).toBe(1);
});

test("a makes page that is missing while a yard reopens removes no car", async () => {
  const tenants = yards("k1", "k2");
  const serve = servedBy(tenants);
  const store = IngestionSnapshotStore.memory();
  const before = await night({ tenants, store, at: NIGHT - 7 * DAY });
  expect(before.accepted).toEqual(all(["k1", "k2"]));
  // One model's page is down, so its cars are checked one by one. The first
  // such check fails, and the makes page is missing when the yard reopens.
  const out = await night({
    tenants,
    store,
    previous: before.cursor,
    site: {
      page: (url, n) => {
        const { host, pathname } = new URL(url);
        if (host.startsWith("k1.") && pathname === "/parts/ACURA/ILX/")
          return { status: 500, body: "" };
        if (host.startsWith("k1.") && pathname.startsWith("/parts/ACURA/ILX/"))
          return n === 1 ? "fail" : { status: 200, body: serve(url) };
        return { status: 200, body: serve(url) };
      },
      open: (landing, n) =>
        landing.startsWith("https://k1.") && (n === 2 || n === 3) ? 404 : 200,
    },
  });
  expect(out.accepted).toEqual(all(["k1", "k2"]));
  expect(out.cars("k1").sort()).toEqual(before.cars("k1").sort());
});

test("a cap reached midway stops the Kernel yards whole, and the healthy yards finish", async () => {
  const out = await night({
    tenants: yards(...BLOCKED, ...HEALTHY),
    spent: (chunk) => (chunk > 2 ? "the cap is spent" : null),
  });
  expect(out.accepted).toEqual(all(HEALTHY));
  expect(Object.keys(out.blocked).sort()).toEqual(BLOCKED);
  // Nothing of a half-read yard is handed over.
  expect(BLOCKED.flatMap(out.cars)).toEqual([]);
});

test("a ledger that is down all night stops only the Kernel yards", async () => {
  const out = await night({
    tenants: yards(...BLOCKED, ...HEALTHY),
    ledgerDown: true,
  });
  expect(out.accepted).toEqual(all(HEALTHY));
  expect(Object.keys(out.blocked).sort()).toEqual(BLOCKED);
  expect(out.browsers).toBe(0);
  expect(out.longestWait).toBe(0);
});

test("a yard whose check comes back midway is blocked whole after one new browser", async () => {
  const tenants = yards("k1", "k2", "h1");
  const serve = servedBy(tenants);
  const out = await night({
    tenants,
    site: {
      open: (landing, n) =>
        landing.startsWith("https://k1.") && n > 1 ? "check" : 200,
      page: (url, n) =>
        url.endsWith("k1.example.com/parts/ACURA/RDX/") && n === 1
          ? "check"
          : { status: 200, body: serve(url) },
    },
  });
  expect(out.accepted).toEqual(all(["k2", "h1"]));
  expect(Object.keys(out.blocked)).toEqual(["k1"]);
  expect(out.cars("k1")).toEqual([]);
  expect(out.browsers).toBe(2);
});

test("switching between the two readers midway changes no car and no order", async () => {
  const tenants = yards("k1", "k2", "h1");
  const kernelOnly = await night({ tenants });
  const switched = await night({
    tenants,
    boat: (chunk) => Math.floor(chunk / 2) % 2 === 1,
  });
  expect(switched.accepted).toEqual(all(["k1", "k2", "h1"]));
  expect(switched.vehicles).toEqual(kernelOnly.vehicles);
});

test("room that runs out after a yard met the check again keeps every accepted car", async () => {
  const tenants = yards("k1", "k2", "k3", "h1", "h2");
  const serve = servedBy(tenants);
  const store = IngestionSnapshotStore.memory();
  const before = await night({ tenants, store, at: NIGHT - 3 * DAY });
  // k1 meets the check on a page or while closing, and Kernel has no second
  // browser to give.
  for (const refusedAt of ["/recent-arrivals/", "/"]) {
    let creates = 0;
    const out = await night({
      tenants,
      store,
      previous: before.cursor,
      site: {
        create: () => (creates++ === 0 ? 200 : 429),
        open: (landing, n) =>
          landing.startsWith("https://k1.") && n > 1 ? "check" : 200,
        page: (url, n) =>
          url === `https://k1.example.com${refusedAt}` &&
          (refusedAt !== "/" || n === 2)
            ? "check"
            : { status: 200, body: serve(url) },
      },
    });
    expect(out.accepted).toMatchObject(all(["h1", "h2"]));
    expect(Object.keys(out.blocked)).toContain("k1");
    for (const code of Object.keys(out.blocked))
      expect(out.cars(code)).toEqual([]);
  }
});

test("a yard stopped by Kernel during closing blocks in one chunk without retrying three chunks", async () => {
  const tenants = yards("k1", "h1");
  const serve = servedBy(tenants);
  const out = await night({
    tenants,
    site: {
      open: (landing, n) =>
        landing.startsWith("https://k1.") && n > 1 ? "check" : 200,
      page: (url, n) =>
        // Fail with a check on the closing make menu reread (n === 2 for /parts/ACURA).
        url === "https://k1.example.com/parts/ACURA" && n === 2
          ? "check"
          : { status: 200, body: serve(url) },
    },
  });
  expect(out.accepted).toEqual(all(["h1"]));
  expect(out.blocked.k1).toContain("is not read again today");
  expect(out.blocked.k1).not.toContain("failed in 3 separate chunks");
});

test("non-Boat yards finish before Kernel opens a browser, and all eight Boat yards share one browser", async () => {
  const eightBoats = Array.from({ length: 8 }, (_, i) => `k${i + 1}`);
  const tenants = yards(...HEALTHY, ...eightBoats);
  const out = await night({ tenants });
  expect(out.accepted).toEqual(all([...HEALTHY, ...eightBoats]));
  expect(out.blocked).toEqual({});
  expect(out.browsers).toBe(1);
});
