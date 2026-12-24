import { expect, test } from "bun:test";
import { isHollanderBasicYard } from "@junkyard-index/crawlers/hollander-placement";
import { Effect } from "effect";
import { collectHollanderPage } from "@junkyard-index/crawlers/hollander-page";
import { HOLLANDER_YARDS, type HollanderYard } from "@junkyard-index/crawlers/hollander-yards";
import { admitHollanderSource } from "./admit.ts";
import {
  parseOrdinaryRoster,
  readOrdinaryPage,
  verifiedBytes,
  type HollanderPiece,
} from "@junkyard-index/crawlers/hollander-archive";
import {
  decodeHollanderHandoff,
  type HollanderHandoff,
  type HollanderRosterReceipt,
} from "./handoff.ts";
import {
  digestBytes,
  observedCardKey,
  rawBodyKey,
} from "@junkyard-index/crawlers/hollander-archive";
import { hollanderPublication, readHollanderPart } from "./publication.ts";
import { loadBasicPage, basicPageKey } from "./basic-page.ts";

const active = HOLLANDER_YARDS[1];

const changed = HOLLANDER_YARDS.reduce((least, yard) =>
  yard.minimum < least.minimum ? yard : least,
);

const encoder = new TextEncoder();

type Scenario = "normal" | "recover" | "below-yard-floor" | "empty" | "wrong-make-membership";

function vin(n: number) {
  const serial = String(n + 1).padStart(8, "0");
  const sum = [...serial].reduce((total, digit, i) => total + Number(digit) * (9 - i), 0) % 11;

  return "00000000" + (sum === 10 ? "X" : String(sum)) + serial;
}

function roster(
  yard: HollanderYard,
  phase: HollanderRosterReceipt["phase"],
  total: number,
  scenario: Scenario,
) {
  const cards = Array.from({ length: total }, (_, i) => {
    const donor =
      yard.code === active.code ? vin(i) : yard.code === changed.code ? vin(100) : "INVALID";

    const heading = yard.code === active.code && i < 2 ? " Focus" : "Ford Focus";

    const stock =
      scenario !== "recover" && yard.code === changed.code && phase === "closing"
        ? "DIFFERENT"
        : String(i);

    return `<div class="individualPartHolder"><span>&#39;20 ${heading}</span><li>VIN ${donor}</li><li>Stock# ${stock}</li><a href="/VehicleDealerShowParts/${yard.tenant}/${i + 1}">car</a></div>`;
  });

  return `<html><!--${phase}--><a class="hpdcLogo">${yard.logo}</a><p>Showing ${total} Vehicles in Inventory</p>${cards.join("")}</html>`;
}

async function fixture(scenario: Scenario = "normal") {
  const now = Date.parse("2026-11-30T10:00:00Z");
  const day = new Date(now - 600_000).toISOString().slice(0, 10);
  const startedAt = Math.min(now - 600_000, Date.parse(day + "T23:50:00Z"));
  const runId = crypto.randomUUID();
  const files = new Map<string, Uint8Array>();

  const archive = {
    read: async (key: string, limit: number) => {
      const raw = files.get(key);

      if (!raw || raw.length > limit) throw Error("Missing or oversized synthetic receipt.");

      return raw;
    },
    putIfAbsent: async (key: string, bytes: Uint8Array) => {
      const saved = files.get(key);

      if (saved && digestBytes(saved) !== digestBytes(bytes))
        throw Error("Synthetic immutable object changed.");
      files.set(key, bytes);
    },
  };

  async function putBody(text: string, card?: { at: number; id: string }) {
    const bytes = encoder.encode(text);
    const sha256 = digestBytes(bytes);

    const key = card
      ? observedCardKey(runId, card.at, card.id, bytes.length)
      : rawBodyKey(day, runId, sha256);

    await archive.putIfAbsent(key, bytes);

    return { sha256, bytes: bytes.length };
  }

  const count = scenario === "below-yard-floor" ? active.minimum : 30;
  const rosters: HollanderRosterReceipt[] = [];

  for (const phase of ["opening", "closing"] as const) {
    for (const yard of HOLLANDER_YARDS) {
      const at = startedAt + 3000 * rosters.length;

      const size =
        yard.code === active.code
          ? count
          : Number(scenario !== "empty" || yard.code !== changed.code);

      const id = crypto.randomUUID();
      rosters.push({
        ...(await putBody(roster(yard, phase, size, scenario), { at, id })),
        yard: yard.code,
        phase,
        attemptId: id,
        startedAt: at,
        receivedAt: at + 1,
        finishedAt: at + 2,
        url: yard.websiteUrl + "VehicleDealerSearch",
        method: "POST",
        form: "hdnChangeDisplay=card",
        status: 200,
        mime: "text/html",
      });
    }
  }

  const membership = Array.from({ length: count }, (_, i) => vin(i));
  const missing = membership.slice(0, 2);

  if (scenario === "wrong-make-membership") missing.reverse();
  const native = [...membership.slice(2), vin(100)];

  const makes = [
    {
      purpose: "missing" as const,
      membersSha256: digestBytes(missing.join(";")),
      ...(await putBody(JSON.stringify([null, "Mazda"]))),
    },
    {
      purpose: "native" as const,
      membersSha256: digestBytes(native.join(";")),
      ...(await putBody(JSON.stringify(native.map(() => null)))),
    },
  ];

  const manifest: HollanderHandoff = {
    source: "hollanderstores",
    day,
    runId,
    version: 1,
    fieldsSha256: "a".repeat(64),
    startedAt,
    closedAt: startedAt + rosters.length * 3000 + 2_000,
    checkpointSha256: digestBytes("synthetic checkpoint"),
    nativeReceipt: digestBytes("terminal link"),
    rosters,
    makes,
  };

  const bytes = encoder.encode(JSON.stringify(manifest));

  const winner = {
    source: manifest.source,
    day,
    runId,
    checkpointSha256: manifest.checkpointSha256,
    nativeReceipt: manifest.nativeReceipt,
    manifestSha256: digestBytes(bytes),
  };

  const handoff = decodeHollanderHandoff(bytes, winner, now);
  const pieces = new Map<string, HollanderPiece>();
  const reads = new Map<string, number>();
  const stages: string[] = [];
  const scoped: string[][] = [];
  const publication = hollanderPublication(winner, archive);

  async function loadPage(receipt: HollanderRosterReceipt) {
    const id = receipt.attemptId;

    const input = {
      day,
      runId,
      phase: receipt.phase,
      attemptId: id,
      sentAt: receipt.startedAt,
      sha256: receipt.sha256,
      bytes: receipt.bytes,
    };

    reads.set(id, (reads.get(id) ?? 0) + 1);
    let piece = pieces.get(id);

    if (!piece) {
      const yard = HOLLANDER_YARDS.find((y) => y.code === receipt.yard);

      if (!yard) throw Error("Unknown synthetic yard.");

      if (isHollanderBasicYard(yard.code)) {
        // This judge supplies the private parser's normalized page. Its image has
        // a separate full-source golden against the ten real large-yard bodies.
        const raw = await verifiedBytes(archive, {
          ...receipt,
          key: observedCardKey(runId, receipt.startedAt, id, receipt.bytes),
        });

        const page = await Effect.runPromise(
          collectHollanderPage(yard, async () => new TextDecoder().decode(raw)),
        );

        const body = encoder.encode(JSON.stringify(page));
        piece = {
          key: basicPageKey({ ...input, yard: yard.code }),
          bytes: body.length,
          sha256: digestBytes(body),
        };
        await archive.putIfAbsent(piece.key, body);
      } else piece = await parseOrdinaryRoster(archive, winner, receipt);
      pieces.set(id, piece);
    }

    if (!isHollanderBasicYard(receipt.yard))
      return readOrdinaryPage(archive, winner, receipt, piece);

    const raw = Effect.succeed({
      get: async (key: string) => {
        const bytes = files.get(key);

        if (!bytes) return null;

        return {
          key,
          size: bytes.length,
          checksums: { sha256: Uint8Array.from(Buffer.from(digestBytes(bytes), "hex")).buffer },
          arrayBuffer: async () => Uint8Array.from(bytes).buffer,
        };
      },
    });

    return Effect.runPromise(loadBasicPage({ raw }, { ...input, yard: receipt.yard }, piece));
  }

  async function admit(prior: number) {
    const result = await admitHollanderSource(handoff, archive, {
      loadPage,
      previousLiveCount: async (codes) => {
        scoped.push([...codes]);

        return prior;
      },
      stageYard: async (batch) => {
        await publication.stageYard(batch);
        stages.push(batch.code);
      },
    });

    const plan = await publication.close(result, startedAt, prior);

    const parts = await Promise.all(
      plan.parts.map((sha, i) => readHollanderPart(winner, archive, i, sha)),
    );

    return { result, plan, parts };
  }

  return { admit, handoff, reads, pieces, stages, scoped };
}

test("closes the winning daily handoff through admission and bounded staged publication", async () => {
  const f = await fixture();
  const { result, plan, parts } = await f.admit(59);
  expect(f.handoff.rosters.length).toBe(HOLLANDER_YARDS.length * 2);
  expect(f.pieces.size).toBe(HOLLANDER_YARDS.length * 2);
  expect(f.reads.size).toBe(HOLLANDER_YARDS.length * 2);

  for (const r of f.handoff.rosters)
    expect(f.reads.get(r.attemptId)).toBe(r.phase === "opening" ? 2 : 1);
  expect(f.stages).toEqual([active.code]);
  expect(f.scoped).toEqual([[active.code]]);
  expect(result.preserved).toHaveLength(HOLLANDER_YARDS.length - 1);
  expect(result.preserved.find((y) => y.code === changed.code)?.reason).toContain(
    "changed surviving",
  );
  expect(plan.expected).toEqual({
    raw: 30 + (HOLLANDER_YARDS.length - 1),
    processed: 30,
    rejected: 1,
    unique: 29,
    reportedDuplicates: 0,
  });
  expect(plan.priorAccepted).toBe(59);
  expect(plan.yards.map((yard) => [yard.code, yard.disposition])).toEqual(
    HOLLANDER_YARDS.map((yard) => [
      yard.code,
      yard.code === active.code ? "accepted" : "preserved",
    ]),
  );
  expect(result.requests).toEqual({
    opening: HOLLANDER_YARDS.length,
    closing: HOLLANDER_YARDS.length,
    lookupBatches: 1,
    total: HOLLANDER_YARDS.length * 2 + 1,
  });
  expect(result.observedVins).toEqual([vin(0)]);
  const vehicles = parts.flatMap((p) => p.vehicles);
  expect(vehicles.map((v) => v.vin)).toEqual(Array.from({ length: 29 }, (_, i) => vin(i + 1)));
  expect(vehicles[0]?.make).toBe("Mazda");
  expect(
    parts
      .flatMap((p) => p.observed)
      .map((v) => v.vin)
      .sort(),
  ).toEqual(Array.from({ length: 30 }, (_, i) => vin(i)).sort());
});

test("a subminimum yard or an insufficient scoped live count prevents closure", async () => {
  const floor = await fixture("below-yard-floor");
  await expect(floor.admit(0)).rejects.toThrow("every yard failed");
  expect(floor.stages).toEqual([]);
  expect(floor.scoped).toEqual([]);
  const baseline = await fixture();
  await expect(baseline.admit(60)).rejects.toThrow("below the 50% drift limit");
  expect(baseline.stages).toEqual([active.code]);
  expect(baseline.scoped).toEqual([[active.code]]);
});

test("an empty native yard or reordered decoder membership fails before any yard stages", async () => {
  const empty = await fixture("empty");
  await expect(empty.admit(0)).rejects.toThrow("count or tenant destinations");
  expect(empty.stages).toEqual([]);
  const reordered = await fixture("wrong-make-membership");
  await expect(reordered.admit(0)).rejects.toThrow("Ordered Hollander make receipt");
  expect(reordered.stages).toEqual([]);
});

test("publishes a formerly preserved yard when its fresh opening and closing agree", async () => {
  const recovered = await fixture("recover");
  const { result, plan, parts } = await recovered.admit(60);
  expect(changed.minimum).toBe(1);
  expect(result.acceptedYards).toEqual([active.code, changed.code]);
  expect(recovered.scoped).toEqual([[active.code, changed.code]]);
  expect(plan.expected).toEqual({
    raw: 30 + (HOLLANDER_YARDS.length - 1),
    processed: 31,
    rejected: 1,
    unique: 30,
    reportedDuplicates: 0,
  });
  expect(
    parts
      .flatMap((p) => p.vehicles)
      .filter((v) => v.locationCode === changed.code)
      .map((v) => v.vin),
  ).toEqual([vin(100)]);
});
