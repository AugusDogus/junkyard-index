import { expect, test } from "bun:test";
import {
  hasUrgiisReadBudget,
  URGIIS_DOCUMENT_BYTES,
  URGIIS_SOURCE_BYTES,
  URGIIS_SOURCE_REQUESTS,
} from "./limits.ts";
import { readUrgiisEvidenceCensus } from "./census.ts";
import { Effect, Schema } from "effect";
import { advanceUrgiisCheckpoint, firstCheckpoint, UrgiisCheckpoint } from "./checkpoint.ts";

import type { UrgiisEvidence } from "./evidence.ts";
import { URGIIS_TENANTS } from "./tenant.ts";

const tenant = URGIIS_TENANTS.lambert;
const make = "/parts/MAKE/";
const model = make + "MODEL/";
const empty = "No Results Found. Try Browsing Our Parts Or Search Again";
const owner = tenant.ownerClaims.join(" ");

function page(path: string, body: string) {
  return {
    url: tenant.origin + path,
    html:
      '<html><head><script>var urgid="MS06";</script><title>Latest Arrivals</title></head><body>' +
      body +
      "</body></html>",
  };
}

const opening = page(
  tenant.makesPath,
  '<div id="iiscont"><div class="iisMakesMenu"><a href="' +
    make +
    '">MAKE<span class="badge">1</span></a></div></div>',
);

const menu = page(
  make,
  '<div id="iiscont"><div id="menumodellist"><a href="' +
    model +
    '">MODEL<span class="badge">1</span></a></div></div>',
);

const rows = [
  page("/", owner),
  opening,
  page(tenant.arrivalsPath, empty),
  menu,
  page(model, '<div id="iiscont">' + empty + "</div>"),
  page("/", owner),
  opening,
  menu,
];

function reservations() {
  const held = new Set<number>(),
    closed = new Set<number>();

  return {
    reserve: (ordinal: number) => {
      const available = !held.has(ordinal);
      held.add(ordinal);

      return Promise.resolve(available);
    },
    sealed: (ordinal: number) => Promise.resolve(closed.has(ordinal)),
    seal: async (ordinal: number) => {
      closed.add(ordinal);
    },
  };
}

test("resumes from immutable receipts after a write succeeds and its acknowledgement is lost", async () => {
  const saved = new Map<number, UrgiisEvidence>();
  const sent: number[] = [];

  const read = (ordinal: number) => {
    sent.push(ordinal);

    return Promise.resolve(rows[ordinal]);
  };

  const persist = {
    ...reservations(),
    read: (ordinal: number) => Promise.resolve(saved.get(ordinal)),
    append: async (ordinal: number, receipt: UrgiisEvidence) => {
      expect(saved.has(ordinal)).toBe(false);
      saved.set(ordinal, receipt);

      if (ordinal === 4) throw new Error("Lost write acknowledgement");
    },
  };

  const interrupted = await Effect.runPromise(
    Effect.flip(advanceUrgiisCheckpoint(tenant, firstCheckpoint, read, persist)),
  );

  expect(interrupted.message).toContain("Lost write acknowledgement");
  expect(saved.size).toBe(5);

  const resumed = await Effect.runPromise(
    advanceUrgiisCheckpoint(tenant, firstCheckpoint, read, persist),
  );

  expect([resumed.state.ordinal, resumed.nativeReads, resumed.reused, resumed.complete]).toEqual([
    8,
    3,
    5,
    false,
  ]);

  const replayed = await Effect.runPromise(
    advanceUrgiisCheckpoint(tenant, firstCheckpoint, read, persist),
  );

  expect(replayed.nativeReads).toBe(0);
  expect(replayed.state).toEqual(resumed.state);

  const recovered = Schema.decodeUnknownSync(UrgiisCheckpoint)(
    JSON.parse(JSON.stringify(resumed.state)),
  );

  const seal = await Effect.runPromise(advanceUrgiisCheckpoint(tenant, recovered, read, persist));
  expect(seal.complete).toBe(true);
  expect(seal.eofReads).toBe(1);
  expect(
    (await Effect.runPromise(advanceUrgiisCheckpoint(tenant, recovered, read, persist))).eofReads,
  ).toBe(0);
  expect(sent).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  let index = 0;

  const census = await Effect.runPromise(
    readUrgiisEvidenceCensus(tenant, () => persist.read(index++)),
  );

  expect(census.responses).toBe(8);
  expect(census.pages[0]?.model.path).toBe(model);
});

test("stops before fetching any further page when a recovered receipt belongs to another yard", async () => {
  const saved: UrgiisEvidence = {
    kind: "owner",
    url: URGIIS_TENANTS.norbs.origin + "/",
    bytes: 100,
  };

  let fetches = 0;

  const error = await Effect.runPromise(
    Effect.flip(
      advanceUrgiisCheckpoint(
        tenant,
        firstCheckpoint,
        async () => {
          fetches++;

          return undefined;
        },
        { ...reservations(), read: () => Promise.resolve(saved), append: () => Promise.resolve() },
      ),
    ),
  );

  expect(error.message).toContain("expected native route");
  expect(fetches).toBe(0);
});

test("keeps concurrent and retried dispatches blocked until the original outcome is recorded", async () => {
  const saved = new Map<number, UrgiisEvidence>();
  const calls: number[] = [];

  const storage = {
    ...reservations(),
    read: (ordinal: number) => Promise.resolve(saved.get(ordinal)),
    append: async (ordinal: number, receipt: UrgiisEvidence) => {
      saved.set(ordinal, receipt);
    },
  };

  const outcome = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();

  const read = async (ordinal: number) => {
    calls.push(ordinal);

    if (ordinal === 0) {
      started.resolve();
      await outcome.promise;
      throw new Error("Connection lost after dispatch");
    }

    return rows[ordinal];
  };

  const run = () =>
    Effect.runPromise(
      advanceUrgiisCheckpoint(tenant, firstCheckpoint, read, storage).pipe(Effect.flip),
    );

  const original = run();
  await started.promise;
  expect((await run()).message).toContain("reserved without a confirmed result");
  outcome.resolve();
  expect((await original).message).toContain("Connection lost");
  expect((await run()).message).toContain("reserved without a confirmed result");
  expect(calls).toEqual([0]);
  // The original owner's validated late receipt releases the run, without a send.
  saved.set(0, {
    kind: "owner",
    url: tenant.origin + "/",
    bytes: Buffer.byteLength(rows[0]?.html ?? ""),
  });
  expect(
    (await Effect.runPromise(advanceUrgiisCheckpoint(tenant, firstCheckpoint, read, storage)))
      .nativeReads,
  ).toBe(7);
  expect(calls).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
});

test("requires a maximum document of byte headroom before any new dispatch", async () => {
  let sends = 0;

  const error = await Effect.runPromise(
    advanceUrgiisCheckpoint(
      tenant,
      { ...firstCheckpoint, bytes: 8 * 1024 ** 3 - 4 * 1024 ** 2 + 1 },
      async () => {
        sends++;

        return undefined;
      },
      {
        ...reservations(),
        read: () => Promise.resolve(undefined),
        append: () => Promise.resolve(),
      },
    ).pipe(Effect.flip),
  );

  expect(error.message).toContain("budget");
  expect(sends).toBe(0);
});

test("keeps exactly one full response of headroom at the source budget boundaries", () => {
  expect(
    hasUrgiisReadBudget(URGIIS_SOURCE_REQUESTS - 1, URGIIS_SOURCE_BYTES - URGIIS_DOCUMENT_BYTES),
  ).toBe(true);
  expect(hasUrgiisReadBudget(URGIIS_SOURCE_REQUESTS, 0)).toBe(false);
  expect(hasUrgiisReadBudget(0, URGIIS_SOURCE_BYTES - URGIIS_DOCUMENT_BYTES + 1)).toBe(false);
});

test("a capped model receipt stops new and resumed checkpoints before another read", async () => {
  const capped = [
    ...rows.slice(0, 3),
    page(
      make,
      '<div id="iiscont"><div id="menumodellist"><a href="' +
        model +
        '">MODEL<span class="badge">52</span></a></div></div>',
    ),
    page(
      model,
      '<div id="iiscont">' +
        '<div class="card-price"><div class="car-details"></div></div>'.repeat(30) +
        "</div>",
    ),
    ...rows.slice(5),
  ];

  const saved = new Map<number, UrgiisEvidence>();
  const sent: number[] = [];

  const storage = {
    ...reservations(),
    read: (ordinal: number) => Promise.resolve(saved.get(ordinal)),
    append: async (ordinal: number, receipt: UrgiisEvidence) => {
      saved.set(ordinal, receipt);
    },
  };

  const read = async (ordinal: number) => {
    sent.push(ordinal);

    return capped[ordinal];
  };

  for (let run = 0; run < 2; run++) {
    const failure = await Effect.runPromise(
      Effect.flip(advanceUrgiisCheckpoint(tenant, firstCheckpoint, read, storage)),
    );

    expect(failure.message).toContain("30-card");
    expect(saved.has(4)).toBe(true);
    expect(sent).toEqual([0, 1, 2, 3, 4]);
  }
});
