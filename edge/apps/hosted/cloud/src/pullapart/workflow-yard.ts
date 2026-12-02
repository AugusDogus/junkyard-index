import { closePullapartYard, PullapartMakePage } from "@junkyard-index/crawlers/pullapart-closure";
import {
  crawlPullapartMake,
  planPullapartMake,
  pullapartGeo,
  pullapartMakes,
} from "@junkyard-index/crawlers/pullapart-crawl";
import { pullapartRequest } from "@junkyard-index/crawlers/pullapart-request";
import { pullapartYard } from "@junkyard-index/crawlers/pullapart-vehicle";
import { PullapartLocation } from "@junkyard-index/crawlers/pullapart-wire";
import { Effect, Schema } from "effect";
import { cacheForMake, type WorkflowContext } from "./workflow-context.ts";
import { runMakeSteps, sealedRead, targets, type MakeCheckpoint } from "./workflow-make.ts";
import { requestHash } from "./receipt.ts";
import { PullapartRun, type PullapartYardRun, workflowError } from "./workflow-run.ts";
import { checkpoint, type PullapartStep } from "./workflow-steps.ts";

export const runPrefix = (runId: string) => "staging/pullapart/" + runId;

export const artifactKey = (runId: string, yard: number) =>
  runPrefix(runId) + "/yards/" + yard + "/closure.json";

export function runPullapartYard(
  input: PullapartYardRun,
  step: PullapartStep,
  context: WorkflowContext,
) {
  return Effect.gen(function* () {
    const { runId, locationId, rosterDigest, day } = input;
    const prefix = runPrefix(runId);

    const location = yield* checkpoint(
      step,
      "verified-yard",
      Effect.gen(function* () {
        const stored = yield* context.store.get(prefix + "/run.json", PullapartRun);

        if (
          stored.runId !== runId ||
          stored.day !== day ||
          stored.mode !== input.mode ||
          stored.workerRunId !== input.workerRunId ||
          stored.startedAt !== input.startedAt ||
          stored.rosterDigest !== rosterDigest
        )
          return yield* workflowError("Pull-A-Part yard input differs from its sealed source run.");

        const directory = yield* context.store.get(
          prefix + "/roster.json",
          Schema.Array(PullapartLocation),
          rosterDigest,
        );

        const yard = directory.find((row) => row.locationID === locationId);

        if (!yard)
          return yield* workflowError("Missing Pull-A-Part yard from the sealed source directory.");

        return yard;
      }),
    );

    const acquire = context.acquire(step, input);
    const archive = context.archive(input);

    const acquireRead = (request: ReturnType<typeof pullapartRequest.makes>) =>
      Effect.gen(function* () {
        const seal = yield* acquire(request);

        return sealedRead(day, archive, new Map([[requestHash(day, request), seal]]));
      });

    const makeRead = yield* acquireRead(pullapartRequest.makes(locationId));

    const ids = yield* checkpoint(
      step,
      "make-ids",
      pullapartMakes(makeRead, locationId).pipe(
        Effect.map((makes) => makes.map((make) => make.makeID)),
      ),
    );

    const pageKey = (id: number) => prefix + "/yards/" + locationId + "/makes/" + id;
    const pages = new Map<number, string>();

    const checked: MakeCheckpoint = (name, schema, effect) =>
      checkpoint(step, name, effect).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)));

    const first = ids[0];

    if (first !== undefined) {
      // The ordinary connector requests its first make page before the yard ZIP.
      const firstSearch = pullapartRequest.search(locationId, first);
      const firstSeal = yield* acquire(firstSearch);
      const geoRead = yield* acquireRead(pullapartRequest.geo(location.zipCode));
      const geo = yield* checkpoint(step, "yard-zip", pullapartGeo(geoRead, location.zipCode));

      for (const makeId of ids) {
        const cache = cacheForMake(context, input, makeId);
        const search = pullapartRequest.search(locationId, makeId);

        const digest = yield* runMakeSteps(day, locationId, makeId, checked, {
          acquire: (request) =>
            request.kind === "search" && request.makeId === first
              ? Effect.succeed(firstSeal)
              : acquire(request),
          plan: (seal) =>
            planPullapartMake(
              { day, locationId, makeId },
              sealedRead(day, archive, new Map([[requestHash(day, search), seal]])),
              cache,
            ),
          putTargets: (index, rows) =>
            context.store.put(pageKey(makeId) + "/targets/" + index, JSON.stringify(rows)),
          getTargets: (index, sha) =>
            context.store.get(pageKey(makeId) + "/targets/" + index, targets, sha),
          stage: (seals) =>
            crawlPullapartMake(
              { runId, day, location, geo, makeId },
              sealedRead(day, archive, seals),
              cache,
            ).pipe(
              Effect.flatMap((page) =>
                context.store.put(pageKey(makeId) + "/page.json", JSON.stringify(page)),
              ),
            ),
        });

        pages.set(makeId, digest);
      }
    }

    return yield* checkpoint(
      step,
      "close-yard",
      Effect.gen(function* () {
        const closure = yield* closePullapartYard(runId, locationId, ids, (makeId) => {
          const sha = pages.get(makeId);

          return sha === undefined
            ? Effect.fail(workflowError("Missing Pull-A-Part make checkpoint for " + makeId))
            : context.store.get(pageKey(makeId) + "/page.json", PullapartMakePage, sha);
        });

        const digest = yield* context.store.put(
          artifactKey(runId, locationId),
          JSON.stringify({ yard: pullapartYard(location), closure }),
        );

        return { runId, rosterDigest, locationId, digest, vehicles: closure.vehicles.length };
      }),
    );
  });
}
