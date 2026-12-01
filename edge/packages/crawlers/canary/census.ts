import assert from "node:assert/strict";
import { Effect } from "effect";
import {
  hollanderProfileRoster,
  hollanderProfileRejected,
  hollanderProfileVin,
} from "../scripts/hollander-profile-fixture.ts";
import { runHollanderSource } from "../src/hollanderstores/source.ts";
import { HOLLANDER_YARDS } from "../src/hollanderstores/yards.ts";

const target = HOLLANDER_YARDS.find((yard) => yard.code === "strickerauto");

assert.ok(target);

// The paired card captures in the pinned qualification have these dimensions.
export const strickerProfile = { yard: target, rows: 12_456, bytes: 47_899_239 } as const;

type Source = Parameters<typeof runHollanderSource>[0];

type Receipt = Awaited<ReturnType<Parameters<Source["capture"]>[1]>>;

export async function verifyStricker(
  rows: number,
  nativeRoster: (phase: "opening" | "closing") => Blob,
) {
  const target = strickerProfile.yard;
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

        const phase = ordinal === 1 ? "opening" : "closing";

        const body =
          yard.code === target.code
            ? nativeRoster(phase)
            : new Blob([hollanderProfileRoster(yard, 1, 1024, phase)]);

        const bytes = body.size;
        assert.equal(bytes, yard.code === target.code ? strickerProfile.bytes : 1024);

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

  return {
    source: "hollanderstores",
    synthetic: true,
    bodyBytes: strickerProfile.bytes,
    rows,
    emitted,
    protected: rejects,
    rosterPosts: result.requests.total,
    elapsedMs: Math.round(performance.now() - start),
  };
}
