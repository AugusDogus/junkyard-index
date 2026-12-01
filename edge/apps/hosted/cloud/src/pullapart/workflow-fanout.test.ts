import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { ensureInstance, fanoutYards, observeYard } from "./workflow-fanout.ts";
import { pullapartYardIds } from "./workflow-roster.ts";
import { dayId, verifyDay, verifyYard, yardId, type PullapartRun } from "./workflow-run.ts";

const day = "2026-11-30";
const mode = "live";
const now = new Date(day + "T01:00:00Z");

const run: PullapartRun = {
  runId: dayId({ day, mode }),
  day,
  mode,
  startedAt: now.getTime(),
  rosterDigest: "f".repeat(64),
};

const result = (id: number) => ({
  runId: run.runId,
  rosterDigest: run.rosterDigest,
  digest: "0".repeat(64),
  vehicles: 17,
  locationId: id,
});

const good = (id: string) => ({ status: "complete", output: result(Number(id.split("-").at(-1))) });

describe("Pull-A-Part native daily Workflows", () => {
  test("default-off live dispatch and UTC/native identity fences", async () => {
    for (const check of [
      verifyDay(run, false, now),
      verifyDay(run, true, new Date("2026-12-01")),
      verifyDay({ ...run, day: "2026-02-30" }, true, now),
      verifyYard({ ...run, locationId: 22 }, yardId(run, 22)),
      verifyYard({ ...run, locationId: 3 }, yardId(run, 4)),
    ])
      expect(Exit.isFailure(await Effect.runPromiseExit(check))).toBe(true);
    await Effect.runPromise(verifyDay({ ...run, mode: "archive" }, false, new Date("2026-12-20")));
  });

  test("recovers a lost create acknowledgement only for a confirmed deterministic instance", async () => {
    const started = Effect.die("acknowledgement lost");
    await Effect.runPromise(
      ensureInstance(run.runId, started, () => Effect.succeed({ status: "running" })),
    );
    const absent = ensureInstance(run.runId, started, () => Effect.succeed({ status: "unknown" }));
    expect(Exit.isFailure(await Effect.runPromiseExit(absent))).toBe(true);
  });

  test("a terminal yard stops new starts and waits for the other active yard", async () => {
    for (const failure of [false, true]) {
      const seen: number[] = [];
      const active = new Set<number>();
      let observedRemainingTwice = false;
      let peak = 0;

      const execute = fanoutYards({
        start: (id) =>
          Effect.sync(() => {
            seen.push(id);
            active.add(id);
            peak = Math.max(peak, active.size);
          }),
        poll: (ordinal, ids) =>
          Effect.gen(function* () {
            const observations = yield* Effect.forEach(ids, (id) =>
              observeYard(run, id, (key) =>
                Effect.succeed(
                  id === 3 && failure
                    ? { status: "errored" }
                    : id === 4 && failure && ordinal === 0
                      ? { status: "running" }
                      : good(key),
                ),
              ),
            );

            for (const result of observations) {
              if (result.kind !== "pending") active.delete(result.locationId);

              if (result.locationId === 4 && ordinal === 1) observedRemainingTwice = true;
            }

            return { observations, now: now.getTime() };
          }),
        wait: () => Effect.void,
      });

      const result = await Effect.runPromiseExit(execute);
      expect(Exit.isFailure(result)).toBe(failure);
      expect(seen).toEqual(failure ? [3, 4] : [...pullapartYardIds]);

      if (failure) expect(observedRemainingTwice).toBe(true);
      expect(peak).toBe(2);

      if (Exit.isSuccess(result))
        expect(result.value.map((entry) => entry.locationId)).toEqual([...pullapartYardIds]);
    }
  });

  test("rejects a successful native output belonging to another yard or source run", async () => {
    for (const output of [
      result(3),
      { ...result(43), rosterDigest: "wrong" },
      { ...result(43), runId: "wrong" },
    ]) {
      const observed = observeYard(run, 43, () => Effect.succeed({ status: "complete", output }));
      expect(Exit.isFailure(await Effect.runPromiseExit(observed))).toBe(true);
    }

    const pending = await Effect.runPromise(
      observeYard(run, 43, () => Effect.succeed({ status: "running" })),
    );

    expect(pending.kind).toBe("pending");
  });
});
