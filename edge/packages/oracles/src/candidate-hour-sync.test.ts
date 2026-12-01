import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { buyerHourFixture } from "./buyer-hour-fixture.ts";
import { candidateDue } from "./candidate-due.ts";
import { syncCandidateHour } from "./candidate-hour-sync.ts";
import { digest } from "./candidate-slot.ts";
import { buyer, now, supplement, workerVersion } from "./candidate-witness-fixture.ts";
import { observeCandidate } from "./candidate-witness.ts";
import { HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { readPrivate, writeImmutable } from "./observation-files.ts";

async function workspace<T>(work: (directory: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "jyi-candidate-sync-"));

  try {
    await chmod(dir, 0o700);

    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const witness = supplement();
const receipt = JSON.stringify(witness);
const key = witness.measured[0]?.receiptSha256;

if (!key) throw Error("Missing synthetic Worker receipt.");

const slots = JSON.stringify(Array.from({ length: 16 }, (_, i) => (i === 0 ? key : null)));

type SealedArchive = Record<"buyer" | "slots" | "candidate", string | null>;

function project() {
  const stored: SealedArchive = { buyer, slots, candidate: null };
  let admitted = false;
  const calls = { measure: 0, preflight: 0, admit: 0, publish: 0 };

  const archive = {
    get: async (kind: keyof typeof stored) => stored[kind],
    admit: async () => {
      calls.admit++;

      if (admitted) throw Error("prior admission");
      admitted = true;
    },
    publish: async (_index: number, body: string) => {
      calls.publish++;
      stored.candidate = body;
    },
  };

  const preflight = async () => {
    calls.preflight++;
  };

  const measure = async () => {
    calls.measure++;

    return receipt;
  };

  const run = (dir: string) =>
    syncCandidateHour(dir, 0, workerVersion, archive, preflight, measure, () => now);

  return { run, archive, stored, calls, measure, preflight };
}

test("only the first observation spends a scan admission; a replacement recovers exact project bytes", async () => {
  const p = project();
  await workspace(async (dir) => {
    expect(await p.run(dir)).toMatchObject({ measuredSlots: 1, corroboratedSlots: 1, gateDays: 0 });
    expect(await p.run(dir)).toMatchObject({ status: "candidate-checkpoint-stable" });
    expect((await readPrivate(join(dir, "candidate-00.verified"), 64))?.toString()).toBe(
      digest(receipt),
    );
  });
  await workspace(async (dir) => {
    await p.run(dir);
    expect((await readPrivate(join(dir, "slots-00.json"), 2048))?.toString()).toBe(slots);
  });
  expect(p.calls).toEqual({ preflight: 1, measure: 1, admit: 1, publish: 1 });
});

test("a lost admission acknowledgement never starts a scan, including after replacement", async () => {
  const p = project();
  const admit = p.archive.admit;
  p.archive.admit = async () => {
    await admit();
    throw Error("lost admission acknowledgement");
  };

  await workspace(async (dir) => {
    await expect(p.run(dir)).rejects.toThrow("lost admission");
    await expect(p.run(dir)).rejects.toThrow("prior candidate scan");
  });
  await workspace(async (dir) => {
    await expect(p.run(dir)).rejects.toThrow("prior admission");
  });
  expect(p.calls).toEqual({ measure: 0, preflight: 2, admit: 2, publish: 0 });
});

test("absent buyer, caller digest mismatch and rejected SQL role spend no admission", async () => {
  const p = project();
  await workspace(async (dir) => {
    p.stored.buyer = null;
    await expect(p.run(dir)).rejects.toThrow("not sealed");
    p.stored.buyer = buyer;
    await expect(
      syncCandidateHour(
        dir,
        0,
        workerVersion,
        p.archive,
        p.preflight,
        p.measure,
        () => now,
        "c".repeat(64),
      ),
    ).rejects.toThrow("expected SHA-256");
    await expect(
      syncCandidateHour(
        dir,
        0,
        workerVersion,
        p.archive,
        async () => {
          throw Error("reader refused");
        },
        p.measure,
        () => now,
      ),
    ).rejects.toThrow("reader refused");
  });
  expect(p.calls).toEqual({ measure: 0, preflight: 0, admit: 0, publish: 0 });
});

test("conflicting ledger and lost publication keep recoverable evidence without replaying", async () => {
  const p = project();
  await workspace(async (dir) => {
    p.stored.slots = JSON.stringify(Array(16).fill("f".repeat(64)));
    await expect(p.run(dir)).rejects.toThrow("conflicts");
    expect(p.stored.candidate).toBeNull();
    p.stored.slots = JSON.stringify(Array(16).fill(null));
    await expect(p.run(dir)).rejects.toThrow("waiting for its measured slot");
    p.stored.slots = slots;
    const put = p.archive.publish;
    p.archive.publish = async (i, b) => {
      await put(i, b);
      throw Error("lost readback");
    };

    await expect(p.run(dir)).rejects.toThrow("lost readback");
    expect(await readPrivate(join(dir, "candidate-00.verified"), 64)).toBeNull();
    await p.run(dir);
  });
  expect(p.calls).toEqual({ measure: 1, preflight: 1, admit: 1, publish: 1 });
});

test("unobserved buyer hours preserve an explicit unmeasured supplement without database access", async () => {
  const p = project(),
    empty = buyerHourFixture(0);

  empty.redis.bucket.records = [];
  empty.redis.bucket.limits.batch = 0;
  empty.redis.bucket.coverage.sourcePresence = "no-retained-records-or-counters";
  p.stored.buyer = JSON.stringify(empty);
  p.stored.slots = JSON.stringify(Array(16).fill(null));
  await workspace(async (dir) => {
    const observe = async (body: string, sha: string, index: number, pin: string) =>
      JSON.stringify(
        await Effect.runPromise(
          observeCandidate(
            body,
            sha,
            index,
            pin,
            async () => {
              throw Error("unexpected Worker call");
            },
            () => now,
          ),
        ),
      );

    expect(
      await syncCandidateHour(dir, 0, workerVersion, p.archive, p.preflight, observe, () => now),
    ).toMatchObject({ measuredSlots: 0, status: "no-supported-replay" });
  });
  expect(p.calls).toEqual({ measure: 0, preflight: 0, admit: 0, publish: 1 });
});

test("recovery rotates past lost hours and rejects a damaged verified supplement", async () => {
  await workspace(async (dir) => {
    const closed = WINDOW_START + 50 * HOUR_MS;
    const prior = new Set<number>();

    for (let i = 0; i < 47; i++) {
      const [latest, older] = await candidateDue(dir, closed + i * 900_000);
      expect(latest).toBe(47);

      if (older !== undefined) prior.add(older);
    }

    expect(prior.size).toBe(47);
    await writeImmutable(dir, "candidate-00.verified", Buffer.from(digest(receipt)));
    await expect(candidateDue(dir, closed)).rejects.toThrow("changed");
  });
});
