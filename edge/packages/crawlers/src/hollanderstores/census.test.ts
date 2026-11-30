import { expect, test } from "bun:test";
import { Effect } from "effect";
import { hollanderCensus } from "./census.ts";
import { collectHollanderPage } from "./census-page.ts";
import { hollanderDrift } from "./census-drift.ts";
import type { StagedHollanderYard } from "./census-admission.ts";
import type { HollanderRow, HollanderPage } from "./roster.ts";
import { HOLLANDER_YARDS, type HollanderYard } from "./yards.ts";

const active = HOLLANDER_YARDS[1];
const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

function vin(i: number) {
  const digits = "112345670123" + String(i).padStart(5, "0");
  const check = weights.reduce((n, w, pos) => n + Number(digits.charAt(pos)) * w, 0) % 11;

  return digits.slice(0, 8) + (check === 10 ? "X" : String(check)) + digits.slice(9);
}

function row(yard: HollanderYard, i: number): HollanderRow {
  return {
    displayYear: "'19",
    make: "FORD",
    model: "FOCUS",
    vin: vin(i),
    stock: "S" + i,
    url: yard.websiteUrl + "VehicleDealerShowParts/" + yard.tenant + "/" + (i + 1),
  };
}

function page(yard: HollanderYard, rows: readonly HollanderRow[]): HollanderPage {
  return { yard: yard.code, total: rows.length, rows };
}

function fixture() {
  const staged: StagedHollanderYard[] = [];

  const readOpening = async (yard: HollanderYard) => {
    if (yard.code === active.code)
      return page(
        yard,
        Array.from({ length: 30 }, (_, i) => row(yard, i)),
      );
    const entry = row(yard, 0);

    return page(yard, [{ ...entry, vin: yard.code === HOLLANDER_YARDS[0].code ? vin(0) : "" }]);
  };

  const readClosing = async (yard: HollanderYard) => {
    const before = await readOpening(yard);

    return yard.code === active.code
      ? before
      : page(
          yard,
          before.rows.map((r) => ({ ...r, stock: "CHANGED" })),
        );
  };

  return {
    staged,
    options: {
      nowYear: 2026,
      previousAcceptedCount: 1_000_000,
      previousLiveCount: async () => 0,
      readOpening,
      readClosing,
      decodedMake: () => null,
      stageYard: async (value: StagedHollanderYard) => {
        staged.push(value);
      },
    },
  };
}

test("counts symmetric turnover, preserves relative ordering and compares every surviving native field", () => {
  const r = Array.from({ length: 10 }, (_, i) => row(active, i));
  const first = page(active, r);
  expect(hollanderDrift(first, page(active, [...r.slice(2), row(active, 100)]))).toBeNull();
  expect(
    hollanderDrift(first, page(active, [...r.slice(2), row(active, 100), row(active, 101)])),
  ).toContain("2 removed, 2 added");
  expect(hollanderDrift(first, page(active, [...r].reverse()))).toContain(
    "order changed, first at surviving position 0",
  );
  expect(
    hollanderDrift(
      first,
      page(
        active,
        r.map((v, i) => (i === 0 ? { ...v, imageUrl: null } : v)),
      ),
    ),
  ).toContain("imageUrl from absent to null");
});

test("only accepted yards stage; a VIN claimed by a preserved yard still protects a rejected survivor", async () => {
  const { staged, options } = fixture();
  const result = await Effect.runPromise(hollanderCensus(options));
  expect(result.acceptedYards).toEqual([active.code]);
  expect(staged.map((s) => s.code)).toEqual([active.code]);
  expect(result.preserved).toHaveLength(62);
  expect(result.count).toBe(29);
  expect(result.observedVins).toEqual([vin(0)]);
  expect(result.accounting).toEqual({
    recordsProcessed: 92,
    recordsRejected: 1,
    recordsExcluded: 62,
    duplicateVehicles: 0,
  });
  expect(result.perYard).toEqual([
    { code: active.code, accepted: 29, rejected: 1, duplicates: 0, total: 30 },
  ]);
  expect(result.requests).toEqual({ opening: 63, closing: 63, lookupBatches: 0, total: 126 });
});

test("every drifted yard fails the source; no yard stages", async () => {
  const { staged, options } = fixture();

  const failure = await Effect.runPromise(
    Effect.flip(
      hollanderCensus({
        ...options,
        readClosing: async (yard) => {
          const before = await options.readOpening(yard);

          return page(
            yard,
            before.rows.map((r) => ({ ...r, stock: "changed" })),
          );
        },
      }),
    ),
  );

  expect(failure.kind).toBe("all-drift");
  expect(staged).toEqual([]);
});

test("quality rejects the entire yard and cannot turn an empty source into an accepted crawl", async () => {
  const { options } = fixture();

  const failure = await Effect.runPromise(
    Effect.flip(
      hollanderCensus({
        ...options,
        readOpening: async (yard) => page(yard, [{ ...row(yard, 0), vin: "" }]),
        readClosing: async (yard) => page(yard, [{ ...row(yard, 0), vin: "" }]),
      }),
    ),
  );

  expect(failure.kind).toBe("admission");
  expect(failure.message).toContain("every yard failed its census or quality guard");
});

test("admission compares only the live counts of publishing yards and refuses a changing opening receipt", async () => {
  const { options } = fixture();

  const baseline = await Effect.runPromise(
    Effect.flip(
      hollanderCensus({
        ...options,
        previousLiveCount: async (accepted) => {
          expect(accepted).toEqual([active.code]);

          return 60;
        },
      }),
    ),
  );

  expect(baseline.kind).toBe("admission");
  let reads = 0;

  const changed = await Effect.runPromise(
    Effect.flip(
      hollanderCensus({
        ...options,
        readOpening: async (yard) => {
          const original = await options.readOpening(yard);

          if (yard.code === active.code && ++reads === 2)
            return page(yard, original.rows.slice(0, 29));

          return original;
        },
      }),
    ),
  );

  expect(changed.kind).toBe("capture");
  expect(changed.message).toContain("opening changed");
});

test("blank native makes require explicit lookup outcomes in encounter order", async () => {
  const { options, staged } = fixture();

  const failure = await Effect.runPromise(
    Effect.flip(
      hollanderCensus({
        ...options,
        readOpening: async (yard) => {
          const before = await options.readOpening(yard);

          if (yard.code !== active.code) return before;

          return page(
            yard,
            before.rows.map((r, i) => ([1, 4].includes(i) ? { ...r, make: null } : r)),
          );
        },
        decodedMake: () => undefined,
        prepareMakes: async (missing) => {
          expect(missing).toEqual([vin(1), vin(4)]);
        },
      }),
    ),
  );

  expect(failure.kind).toBe("capture");
  expect(failure.message).toContain("missing or invalid");
  expect(staged).toEqual([]);
});

function listPage(yard: HollanderYard, pageNumber: number, firstId: number, count = 21) {
  const rows = Array.from({ length: pageNumber === 1 ? 20 : count - 20 }, (_, i) => {
    const r = row(yard, firstId + i);

    return (
      "<tr>" +
      [r.displayYear, r.model, r.stock, "", "", "" + r.vin, "", '<a href="' + r.url + '">Parts</a>']
        .map((cell) => "<td>" + cell + "</td>")
        .join("") +
      "</tr>"
    );
  });

  const footer =
    pageNumber === 1
      ? '1 <a href="/VehicleDealerSearch?page=2">2</a>'
      : '<a href="/VehicleDealerSearch?page=1">1</a> 2';

  return (
    '<html><body><a class="hpdcLogo">' +
    yard.logo +
    "</a> Showing " +
    count +
    ' Vehicles in Inventory <table class="table"><tbody>' +
    rows.join("") +
    "</tbody><tfoot>" +
    footer +
    "</tfoot></table></body></html>"
  );
}

test("assembles the twenty-row form of the pinned paged template and rejects repeated cross-page destinations or a changed total", async () => {
  const paged: HollanderYard = {
    ...active,
    code: "aaaparts",
    tenant: "69",
    logo: "Synthesized paged yard",
    websiteUrl: "https://aaaparts.hollanderstores.com/",
  };

  const reads: number[] = [];

  const full = await Effect.runPromise(
    collectHollanderPage(paged, async (n) => {
      reads.push(n);

      return listPage(paged, n, (n - 1) * 20);
    }),
  );

  expect(reads).toEqual([1, 2]);
  expect(full.total).toBe(21);
  expect(full.rows.at(-1)?.url).toBe(row(paged, 20).url);

  const duplicate = await Effect.runPromise(
    Effect.flip(collectHollanderPage(paged, async (n) => listPage(paged, n, 0))),
  );

  expect(duplicate.message).toContain("repeated a destination between list pages");

  const changed = await Effect.runPromise(
    Effect.flip(
      collectHollanderPage(paged, async (n) => listPage(paged, n, (n - 1) * 20, n === 1 ? 21 : 22)),
    ),
  );

  expect(changed.message).toContain("changed between list pages");
});

test("uses the exact 10% rejection and integer previous-count thresholds", async () => {
  const { options } = fixture();

  async function run(extra: number, previous: number) {
    const source = async (yard: HollanderYard) => {
      const before = await options.readOpening(yard);

      return yard.code === active.code
        ? page(
            yard,
            before.rows.map((r, i) => (i > 0 && i <= extra ? { ...r, vin: "" } : r)),
          )
        : before;
    };

    return Effect.runPromiseExit(
      hollanderCensus({
        ...options,
        readOpening: source,
        readClosing: async (yard) =>
          yard.code === active.code ? source(yard) : options.readClosing(yard),
        previousLiveCount: async () => previous,
      }),
    );
  }

  expect((await run(2, 55))._tag).toBe("Success");
  expect((await run(2, 56))._tag).toBe("Failure");
  expect((await run(3, 0))._tag).toBe("Failure");
});

test("source row budget includes drifted and low-quality yards before any decode or closing reads", async () => {
  let last = 0,
    closes = 0,
    prepared = 0;

  const { options } = fixture();

  const failure = await Effect.runPromise(
    Effect.flip(
      hollanderCensus({
        ...options,
        readOpening: async (yard) => {
          const n = last++ < 4 ? 25_000 : 1;

          return page(
            yard,
            Array.from({ length: n }, (_, i) => ({ ...row(yard, i), vin: "" })),
          );
        },
        readClosing: async (yard) => {
          closes++;

          return options.readClosing(yard);
        },
        prepareMakes: async () => {
          prepared++;
        },
      }),
    ),
  );

  expect(failure.kind).toBe("capture");
  expect(failure.message).toContain("census exceeds");
  expect(last).toBe(5);
  expect([prepared, closes]).toEqual([0, 0]);
});
