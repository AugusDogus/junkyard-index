import { expect, test } from "bun:test";
import { Effect, type Schema } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { runPypDaily, PypDailyError, type PypDailyPorts, type PypDayManifest } from "./daily.ts";

const start = Date.UTC(2026, 10, 30, 9);
const yards = Array.from({ length: 20 }, (_, n) => String(1000 + n));

const raw = (code: string, n: number) => ({
  YardCode: code,
  Year: "2012",
  Make: "Honda",
  Model: "Civic",
  InYardDate: "2026-11-30",
  StockNumber: "S" + n,
  Vin: n === 499 ? "" : "v" + n,
  Photos: [],
});

const location = (code: string) => ({
  LocationCode: code,
  LocationPageURL: "",
  Name: "Yard " + code,
  DisplayName: "Yard " + code,
  Address: "1 Road",
  City: "Riverside",
  State: "California",
  StateAbbr: "CA",
  Zip: "90000",
  Phone: "",
  Lat: 32,
  Lng: -117,
  Distance: 0,
  LegacyCode: "",
  Primo: "",
  Urls: {
    Store: "/store/",
    Interchange: "",
    Inventory: "/inventory/",
    Prices: "/prices/",
    Directions: "",
    SellACar: "",
    Contact: "",
    CustomerServiceChat: null,
    CarbuyChat: null,
    Deals: "",
    Parts: "/parts/",
  },
});

function fixture() {
  const bodies = new Map<string, Uint8Array>();
  let clock = start;

  function receipt(data: Schema.Json) {
    const bytes = Buffer.from(JSON.stringify(data));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    bodies.set(sha256, bytes);

    return { attemptId: randomUUID(), receivedAt: ++clock, bytes: bytes.length, sha256 };
  }

  const dir = (codes: readonly string[]) => receipt(codes.map(location));

  const page = (yard: string, page: number, n: number, echo = yard) => ({
    yard,
    page,
    body: receipt({
      Success: true,
      Errors: [],
      Messages: [],
      ResponseData: {
        Request: {
          YardCode: [echo],
          PageSize: 500,
          PageNumber: page + 1,
          Filter: "",
          FilterDeals: false,
        },
        Vehicles: Array.from({ length: n }, (_, i) => raw(yard, i)),
      },
    }),
  });

  const first = yards[0] ?? "";

  const dir1 = dir(yards),
    head = page(first, 0, 500),
    dir2 = dir(yards.toReversed()),
    end = page(first, 1, 0);

  const rest = yards.slice(1).map((y) => page(y, 0, 1));

  const run: PypDayManifest = {
    source: "pyp",
    version: 1,
    day: "2026-11-30",
    runId: randomUUID(),
    startedAt: start,
    closedAt: start + 60_000,
    chunks: [
      { directory: dir1, pages: [head] },
      { directory: dir2, pages: [end, ...rest] },
    ],
  };

  const cached = new Map<number, { raw: number; vehicles: number }>();
  const loads: string[] = [];
  const staged: number[] = [];
  const stagedYards: number[] = [];

  const ports: PypDailyPorts = {
    read: (ref) => {
      loads.push(ref.attemptId);
      const bytes = bodies.get(ref.sha256);

      return bytes
        ? Effect.succeed(bytes)
        : Effect.fail(new PypDailyError({ message: "missing body" }));
    },
    stageYards: (chunk, list) =>
      Effect.sync(() => {
        expect(list.length).toBe(20);
        stagedYards.push(chunk);
      }),
    stagePage: (ordinal, _yard, _page, list) =>
      Effect.sync(() => {
        staged.push(ordinal);

        if (!ordinal) expect(list.length).toBe(499);
      }),
    step: (ordinal, work) =>
      Effect.suspend(() => {
        const old = cached.get(ordinal);

        return old
          ? Effect.succeed(old)
          : work.pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  cached.set(ordinal, result);
                }),
              ),
            );
      }),
  };

  return {
    run,
    ports,
    loads,
    staged,
    stagedYards,
    bodies,
    head,
    dir1,
    dir2,
    end,
    rest,
    page,
    dir,
    first,
  };
}

test("resumes the frozen directory and requires an empty terminal page after 500 native rows", async () => {
  const f = fixture();
  const summary = await Effect.runPromise(runPypDaily(f.run, f.ports));
  expect(summary).toMatchObject({
    yards: 20,
    pages: 21,
    chunks: 2,
    raw: 519,
    vehicles: 518,
    liveGateDays: 0,
  });
  expect(f.staged).toHaveLength(21);
  expect(f.stagedYards).toEqual([0, 1]);
  f.loads.length = 0;
  expect(await Effect.runPromise(runPypDaily(f.run, f.ports))).toEqual(summary);
  expect(f.loads).toEqual([f.dir1.attemptId, f.dir2.attemptId]);
  expect(f.staged).toHaveLength(21);
});

test("rejects omitted stores, reordered pages and complete-sized pages without their terminal successor", async () => {
  const f = fixture();
  const beginning = { directory: f.dir1, pages: [f.head] };
  const changedDirectory = { ...f.dir(yards.slice(1)), receivedAt: f.dir1.receivedAt };

  const cases = [
    [beginning],
    [{ directory: changedDirectory, pages: [f.head] }],
    [beginning, { directory: f.dir2, pages: f.rest }],
    [beginning, { directory: f.dir2, pages: [{ ...f.end, page: 0 }, ...f.rest] }],
  ];

  for (const parts of cases) {
    expect(
      (await Effect.runPromiseExit(runPypDaily({ ...f.run, chunks: parts }, f.ports)))._tag,
    ).toBe("Failure");
  }
});

test("refuses changed bytes, replayed physical receipts, a foreign store and directory drift", async () => {
  const cases = ["body", "physical", "echo", "directory", "day"];

  for (const which of cases) {
    const f = fixture();
    const changed = which === "echo" ? f.page(f.first, 0, 500, "elsewhere") : f.head;
    const head = { ...changed, body: { ...changed.body, receivedAt: f.head.body.receivedAt } };

    const second =
      which === "directory"
        ? { ...f.dir([...yards.slice(1), "2001"]), receivedAt: f.dir2.receivedAt }
        : f.dir2;

    if (which === "body") f.bodies.set(f.head.body.sha256, Buffer.from("{}"));

    const close =
      which === "physical"
        ? { ...f.end, body: { ...f.end.body, attemptId: f.head.body.attemptId } }
        : f.end;

    const run = {
      ...f.run,
      day: which === "day" ? "2026-11-29" : f.run.day,
      chunks: [
        { directory: f.dir1, pages: [head] },
        { directory: second, pages: [close, ...f.rest] },
      ],
    };

    expect((await Effect.runPromiseExit(runPypDaily(run, f.ports)))._tag).toBe("Failure");
  }
});
