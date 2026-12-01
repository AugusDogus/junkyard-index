import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  hollanderProfileRoster,
  hollanderProfileRejected,
  hollanderProfileVin,
} from "./hollander-profile-fixture.ts";
import { runHollanderSource } from "../src/hollanderstores/source.ts";
import { HOLLANDER_YARDS, type HollanderYard } from "../src/hollanderstores/yards.ts";

// Archived qualification dimensions and a larger synthetic stress at the same body size.
const bodyBytes = 47_899_239;
const archivedRows = 12_456;
const stressRows = 24_920;
const stricker = HOLLANDER_YARDS.find((yard) => yard.code === "strickerauto");

assert.ok(stricker);

type Source = Parameters<typeof runHollanderSource>[0];

type Receipt = Awaited<ReturnType<Parameters<Source["capture"]>[1]>>;

async function measure(dir: string, rows: number, target: HollanderYard) {
  const posts = new Map<string, number>();
  const saved = new Map<string, Receipt>();
  const rejects = hollanderProfileRejected(rows);
  let emitted = 0;
  const start = performance.now();

  const result = await Effect.runPromise(
    runHollanderSource({
      runId: crypto.randomUUID(),
      startedAt: Date.now(),
      nowYear: 2026,
      previousAcceptedCount: null,
      previousLiveCount: async () => 0,
      captureMakes: async (_key, load) => load(),
      capture: async (key, load) => {
        const existing = saved.get(key);

        if (existing) return existing;
        const receipt = await load();

        // A saved opening is replayed once. Include that retained working set.
        if (key.includes("/opening/")) saved.set(key, receipt);

        return receipt;
      },
      makeStore: {
        read: async (vins) => vins.map(() => null),
        write: async () => {
          throw new Error("Unexpected decode.");
        },
      },
      transport: async ({ yard: code, url, init }) => {
        const index = HOLLANDER_YARDS.findIndex((y) => y.code === code);
        const yard = HOLLANDER_YARDS[index];
        assert.ok(yard);
        assert.equal(url, yard.websiteUrl + "VehicleDealerSearch");
        assert.equal(init.method, "POST");
        assert.equal(init.body?.toString(), "hdnChangeDisplay=card");
        const ordinal = (posts.get(yard.code) ?? 0) + 1;
        assert.ok(ordinal <= 2);
        posts.set(yard.code, ordinal);

        const body =
          yard.code === target.code
            ? Bun.file(join(dir, (ordinal === 1 ? "opening" : "closing") + ".html"))
            : new Blob([
                hollanderProfileRoster(yard, 1, 1024, ordinal === 1 ? "opening" : "closing"),
              ]);

        const bytes = body.size;

        return new Response(body, {
          headers: { "content-type": "text/html", "content-length": String(bytes) },
        });
      },
      stageYard: async (stage) => {
        if (stage.code !== target.code) return;
        assert.equal(emitted, 0);
        assert.equal(stage.observedVins.length, rejects);
        const observed = new Set(stage.observedVins);

        for (let i = 1; i <= rejects; i++) assert.ok(observed.has(hollanderProfileVin(target, i)));

        for (const donor of stage.vehicles) {
          emitted++;
          const id: number = rejects + emitted;
          assert.equal(donor.vin, hollanderProfileVin(target, id));
          assert.equal(donor.stockNumber, "S" + id);
          assert.equal(
            donor.detailsUrl,
            target.websiteUrl + "VehicleDealerShowParts/" + target.tenant + "/" + id,
          );
          assert.equal(donor.locationCode, target.code);
        }
      },
    }),
  );

  assert.equal(emitted, rows - rejects);
  assert.ok(result.acceptedYards.includes(target.code));
  assert.equal(result.accounting.recordsProcessed, rows + 62);
  assert.equal(result.accounting.recordsRejected, rejects);
  assert.equal(result.requests.total, 126);
  assert.equal(posts.size, 63);
  assert.ok([...posts.values()].every((count) => count === 2));
  console.log(
    JSON.stringify({
      source: "hollanderstores",
      synthetic: true,
      bodyBytes,
      rows,
      emitted,
      protected: rejects,
      rosterPosts: result.requests.total,
      elapsedMs: Math.round(performance.now() - start),
    }),
  );
}

const [size = String(archivedRows), privateDir] = process.argv.slice(2);
const rows = Number(size);

assert.ok(rows === archivedRows || rows === stressRows, "Pass 12456 or 24920 rows.");

if (privateDir) {
  await measure(privateDir, rows, stricker);
} else {
  const dir = await mkdtemp(join(tmpdir(), "hollander-container-profile-"));

  try {
    for (const phase of ["opening", "closing"] as const) {
      const written: number = await Bun.write(
        join(dir, phase + ".html"),
        hollanderProfileRoster(stricker, rows, bodyBytes, phase),
      );

      assert.equal(written, bodyBytes);
    }

    // Fixture preparation runs outside the timed process.
    const measured = Bun.spawn(
      ["/usr/bin/time", "-v", process.execPath, import.meta.path, size, dir],
      {
        stdout: "inherit",
        stderr: "inherit",
      },
    );

    assert.equal(await measured.exited, 0, "Stricker container profile failed.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
