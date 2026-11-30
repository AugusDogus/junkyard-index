import { randomBytes } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { candidateSearch } from "./candidate-search.ts";
import {
  CandidateReply,
  type CandidateSlot,
  digest,
  requestDigest,
  sealedCandidatePlan,
} from "./candidate-slot.ts";
import { measureCandidateRequests } from "./hourly-candidate-snapshot.ts";
import { compareSealedCandidates } from "./hourly-shadow-candidate.ts";
import { EXPIRES, HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { CaptureFailed } from "./private-capture.ts";

type Relay = (command: CandidateSlot, signal: AbortSignal) => Promise<string>;

const fail = (message: string) => new CaptureFailed({ message });

const reader = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows =
    yield* sql`SELECT current_user AS login, current_setting('transaction_read_only') AS mode`;

  yield* Schema.decodeUnknownEffect(
    Schema.Tuple([
      Schema.Struct({
        login: Schema.Literal("jyi_buyer_witness_dec01"),
        mode: Schema.Literal("on"),
      }),
    ]),
  )(rows).pipe(Effect.mapError(() => fail("Use the dedicated read-only candidate witness login.")));
});

export function observeCandidate(
  body: string,
  buyerSha256: string,
  index: number,
  workerVersion: string,
  relay: Relay,
  clock = Date.now,
) {
  return Effect.gen(function* () {
    const startedAt = clock();

    const { window, hour, archivedAt, plan } = yield* sealedCandidatePlan(
      body,
      buyerSha256,
      index,
      startedAt,
    );

    const measured: Array<
      Pick<CandidateReply, "slot" | "requestSha256" | "startedAt" | "finishedAt" | "challenge"> & {
        elapsedMs: number;
        receiptSha256: string;
      }
    > = [];

    const locators = new Map(plan.requests.map((req, slot) => [requestDigest(req), slot]));

    const worker: typeof candidateSearch = Effect.sync(() => {
      // Generated only after the independent SQL snapshot has completed. A
      // response from a previous snapshot cannot corroborate this measurement.
      const challenge = randomBytes(32).toString("hex");

      return (spec, access) =>
        Effect.gen(function* () {
          const sha256 = requestDigest({ spec, hidden: access?.hiddenSources ?? [] });
          const slot = locators.get(sha256);

          if (slot === undefined)
            return yield* fail("Candidate request is outside the sealed hour.");

          const command: CandidateSlot = {
            version: 1,
            windowStart: WINDOW_START,
            index,
            buyerSha256,
            slot,
            challenge,
          };

          const value = yield* Effect.tryPromise({
            try: (signal) => relay(command, signal),
            catch: () => fail("The candidate relay could not return this fixed slot."),
          });

          const r = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CandidateReply))(
            value,
            {
              onExcessProperty: "error",
            },
          ).pipe(Effect.mapError(() => fail("Invalid candidate relay measurement.")));

          if (
            r.index !== index ||
            r.buyerSha256 !== buyerSha256 ||
            r.challenge !== challenge ||
            r.slot !== slot ||
            r.workerVersion !== workerVersion ||
            r.requestSha256 !== sha256 ||
            r.startedAt < archivedAt ||
            r.finishedAt >= EXPIRES
          )
            return yield* fail(
              "The candidate reply does not attest the requested hour, snapshot, or Worker.",
            );
          measured.push({
            slot,
            challenge,
            receiptSha256: digest(value),
            requestSha256: sha256,
            startedAt: r.startedAt,
            finishedAt: r.finishedAt,
            elapsedMs: r.result.elapsedMs,
          });

          return r.result;
        });
    });

    const candidate = yield* compareSealedCandidates(window, hour.logs.logs, index, (requests) =>
      Effect.gen(function* () {
        // Never consult PG_MIGRATION_URL in the observer.
        const url = yield* Config.Redacted("CANDIDATE_WITNESS_READER_URL");

        return yield* reader.pipe(
          Effect.andThen(measureCandidateRequests(requests, worker)),
          Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
        );
      }),
    );

    const finishedAt = clock();

    if (finishedAt < startedAt || finishedAt >= EXPIRES)
      return yield* fail("The candidate witness finished outside its observation window.");
    const closedAt = WINDOW_START + (index + 1) * HOUR_MS;

    return {
      version: 1,
      windowStart: WINDOW_START,
      index,
      buyerSha256,
      workerVersion,
      archivedAt,
      startedAt,
      finishedAt,
      delayFromHourCloseMs: startedAt - closedAt,
      crossedNextHourClose: finishedAt >= closedAt + HOUR_MS,
      measured,
      candidate,
    };
  });
}
