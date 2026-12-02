import { expect, test } from "bun:test";
import type { PullapartRequest } from "@junkyard-index/crawlers/pullapart-request";
import { Effect, Exit, Schema } from "effect";
import {
  checkedSeal,
  runMakeSteps,
  targets,
  type MakeCheckpoint,
  type Target,
} from "./workflow-make.ts";
import { workflowError } from "./workflow-run.ts";
import { objectDigest } from "./workflow-store.ts";

test("resumes the second make without repeating the completed make's origin, R2 or SQL work", async () => {
  const day = "2026-11-30";
  const serialized = new Map<string, unknown>();
  const objects = new Map<string, readonly Target[]>();
  const calls: string[] = [];

  const step: MakeCheckpoint = (name, schema, work) =>
    Effect.gen(function* () {
      if (serialized.has(name))
        return yield* Schema.decodeUnknownEffect(schema)(serialized.get(name));
      const value = yield* work;
      serialized.set(name, structuredClone(value));

      return value;
    });

  let suspend = true;

  const run = () =>
    Effect.gen(function* () {
      for (const makeId of [10, 20]) {
        const unit = (activity: string) => calls.push(makeId + "-" + activity);
        const key = (index: number) => makeId + "/targets/" + index;

        const acquire = (request: PullapartRequest) =>
          step(
            "acquire-" + makeId + "-" + request.kind,
            Schema.Null,
            Effect.gen(function* () {
              unit(request.kind);

              if (makeId === 20 && request.kind === "image" && suspend) {
                suspend = false;

                return yield* workflowError("simulated suspension awaiting a permit");
              }

              return null;
            }),
          );

        yield* runMakeSteps(day, 3, makeId, step, {
          acquire,
          plan: () =>
            Effect.sync(() => {
              unit("search-archive");
              unit("cache-sql");

              return { enrichments: [{ locID: 3, ticketID: makeId, lineID: 1 }] };
            }),
          putTargets: (i, rows) =>
            Effect.sync(() => {
              unit("plan-write");
              objects.set(key(i), rows);

              return objectDigest(JSON.stringify(rows));
            }),
          getTargets: (i, digest) =>
            Effect.gen(function* () {
              unit("plan-read");
              const rows = objects.get(key(i));

              if (!rows || objectDigest(JSON.stringify(rows)) !== digest)
                return yield* workflowError("invalid stage");

              return yield* Schema.decodeUnknownEffect(targets)(rows);
            }),
          stage: (seals) =>
            Effect.sync(() => {
              unit("canonical-read");
              expect(seals.size).toBe(3);

              return objectDigest("canonical" + makeId);
            }),
        });
      }
    });

  expect(Exit.isFailure(await Effect.runPromiseExit(run()))).toBe(true);
  calls.length = 0;
  await Effect.runPromise(run());
  expect(calls).toEqual(["20-image", "20-canonical-read"]);
});

test("malformed paid-for enrichment stops acquisition before the image and next vehicle", async () => {
  const calls: string[] = [];

  const work = runMakeSteps("2026-11-30", 3, 10, (_name, _schema, effect) => effect, {
    acquire: (request) =>
      Effect.gen(function* () {
        calls.push(request.kind);

        return yield* checkedSeal({
          request,
          status: 200,
          body: request.kind === "detail" ? '{"error":"offline"}' : "{}",
        });
      }),
    plan: () =>
      Effect.succeed({
        enrichments: [
          { locID: 3, ticketID: 1, lineID: 1 },
          { locID: 3, ticketID: 2, lineID: 1 },
        ],
      }),
    putTargets: () => Effect.succeed("a".repeat(64)),
    getTargets: () =>
      Effect.succeed([
        { locID: 3, ticketID: 1, lineID: 1 },
        { locID: 3, ticketID: 2, lineID: 1 },
      ]),
    stage: () => Effect.die("unreachable canonical stage"),
  });

  expect(Exit.isFailure(await Effect.runPromiseExit(work))).toBe(true);
  expect(calls).toEqual(["search", "detail"]);
});
