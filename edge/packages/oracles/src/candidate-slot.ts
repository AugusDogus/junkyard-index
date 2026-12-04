import { createHash } from "node:crypto";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { validateBuyer } from "./boat-window-buyer.ts";
import {
  newestReplay,
  planCandidateRequests,
  type CandidateRequest,
} from "./hourly-candidate-plan.ts";
import { EXPIRES, HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { windowFromBuckets } from "./hourly-shadow-window.ts";
import { CaptureFailed } from "./private-capture.ts";

export const digest = (body: string) => createHash("sha256").update(body).digest("hex");

const sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const index = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 47 }));
const slot = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 }));
const strict = { onExcessProperty: "error" } as const;

const identity = {
  version: Schema.Literal(1),
  windowStart: Schema.Literal(WINDOW_START),
  index,
  buyerSha256: sha,
};

const receiptKey = {
  ...identity,
  slot,
  challenge: sha,
};

const command = Schema.Struct({
  ...receiptKey,
  record: Schema.Natural.check(Schema.isLessThanOrEqualTo(63)),
  ordinal: Schema.Natural.check(Schema.isLessThanOrEqualTo(63)),
  logRow: Schema.Natural,
  requestSha256: sha,
});

export type CandidateSlot = typeof command.Type;

export const WorkerPage = Schema.Struct({
  nbHits: Schema.Natural,
  hits: Schema.Array(
    Schema.Struct({
      objectID: Schema.String.check(Schema.isPattern(/^[A-HJ-NPR-Z0-9]{17}$/u)),
      source: IngestionSource,
    }),
  ).check(
    Schema.isMaxLength(1000),
    Schema.makeFilter((rows) => new Set(rows.map((row) => row.objectID)).size === rows.length),
  ),
  elapsedMs: Schema.Natural,
});

export const CandidateReply = Schema.Struct({
  ...receiptKey,
  requestSha256: sha,
  workerVersion: Schema.String.check(
    Schema.isPattern(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u),
  ),
  startedAt: Schema.Natural,
  finishedAt: Schema.Natural,
  result: WorkerPage,
}).check(Schema.makeFilter((r) => r.startedAt <= r.finishedAt));

export type CandidateReply = typeof CandidateReply.Type;

export function encodeCandidateReply(r: CandidateReply) {
  const {
    version,
    windowStart,
    index,
    buyerSha256,
    slot,
    challenge,
    requestSha256,
    workerVersion,
    startedAt,
    finishedAt,
    result,
  } = r;

  return JSON.stringify({
    version,
    windowStart,
    index,
    buyerSha256,
    slot,
    challenge,
    requestSha256,
    workerVersion,
    startedAt,
    finishedAt,
    result: {
      nbHits: result.nbHits,
      hits: result.hits.map(({ objectID, source }) => ({ objectID, source })),
      elapsedMs: result.elapsedMs,
    },
  });
}

export function requestDigest(request: Pick<CandidateRequest, "spec" | "hidden">) {
  const {
    terms,
    sort,
    makes,
    models,
    yardNames,
    service,
    earliestArrival,
    minimumYear,
    maximumYear,
    page,
    hitsPerPage,
  } = request.spec;

  return digest(
    JSON.stringify([
      {
        terms,
        sort,
        makes,
        models,
        yardNames,
        service,
        earliestArrival,
        minimumYear,
        maximumYear,
        page,
        hitsPerPage,
      },
      request.hidden,
    ]),
  );
}

const fail = (message: string) => new CaptureFailed({ message });

export function sealedCandidatePlan(
  body: string,
  buyerSha256: string,
  index: number,
  now: number,
  workerVersion: string,
) {
  return Effect.gen(function* () {
    if (Buffer.byteLength(body) > 3 * 1024 * 1024 || digest(body) !== buyerSha256)
      return yield* fail(
        "The candidate source exceeded its bound or failed its immutable receipt digest.",
      );

    const hour = yield* Effect.try({
      try: () => {
        const value: unknown = JSON.parse(body);

        if (JSON.stringify(value) !== body) throw Error();

        return validateBuyer(value, index);
      },
      catch: () =>
        fail("The candidate source is not the compact validated buyer receipt for this hour."),
    });

    const archivedAt = Math.max(
      hour.source.capturedAt,
      Date.parse(hour.redis.capturedAt),
      Date.parse(hour.logs.capturedAt),
    );

    if (!Number.isSafeInteger(now) || now < archivedAt || now >= EXPIRES)
      return yield* fail(
        "Candidate measurement is outside the sealed source's observation interval.",
      );

    const window = yield* windowFromBuckets(new Map([[index, hour.redis.bucket]]));

    const plan = yield* planCandidateRequests(
      window,
      hour.logs.logs,
      index,
      newestReplay(workerVersion),
    );

    return { window, hour, archivedAt, plan };
  });
}

export type SlotStore = {
  readBuyer: (index: number) => Promise<string>;
  reserve: (index: number, slot: number) => Promise<"reserved" | "existing">;
  read: (index: number, slot: number) => Promise<string | null>;
  publish: (reply: CandidateReply) => Promise<void>;
};

type StageSearch = (
  request: CandidateRequest,
  signal: AbortSignal,
) => Promise<typeof WorkerPage.Type>;

export function serveCandidateSlot(
  body: string,
  storage: SlotStore,
  search: StageSearch,
  workerVersion: string,
  clock = Date.now,
) {
  return Effect.gen(function* () {
    if (Buffer.byteLength(body) > 512)
      return yield* fail("Candidate slot request exceeds 512 bytes.");

    const c = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(command))(body, strict).pipe(
      Effect.mapError(() => fail("Invalid candidate slot request.")),
    );

    const now = clock();
    const closed = WINDOW_START + (c.index + 1) * HOUR_MS;

    if (!Number.isSafeInteger(now) || now < closed || now >= EXPIRES)
      return yield* fail("Candidate replay is outside the fixed hour's active window.");

    const read = <A>(work: () => Promise<A>) =>
      Effect.tryPromise({
        try: work,
        catch: () => fail("Private candidate receipt storage is unavailable."),
      });

    const bytes = yield* read(() => storage.readBuyer(c.index));
    const { plan } = yield* sealedCandidatePlan(bytes, c.buyerSha256, c.index, now, workerVersion);
    const request = plan.requests[c.slot];

    if (!request) return yield* fail("The sealed buyer receipt has no replay in this slot.");

    const requestSha256 = requestDigest(request);

    const ref = request.references.find(
      (r) => r.record === c.record && r.ordinal === c.ordinal && r.logRow === c.logRow,
    );

    if (!ref || requestSha256 !== c.requestSha256)
      return yield* fail("The candidate locator disagrees with its stored buyer page.");
    const decode = Schema.decodeUnknownEffect(CandidateReply);

    if ((yield* read(() => storage.reserve(c.index, c.slot))) === "existing") {
      const previous = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CandidateReply))(
        yield* read(() => storage.read(c.index, c.slot)),
        strict,
      ).pipe(
        Effect.mapError(() => fail("This slot was reserved but has no completed measurement.")),
      );

      if (
        previous.challenge !== c.challenge ||
        previous.buyerSha256 !== c.buyerSha256 ||
        previous.requestSha256 !== requestSha256 ||
        previous.workerVersion !== workerVersion ||
        previous.index !== c.index ||
        previous.slot !== c.slot
      )
        return yield* fail("This slot belongs to an earlier candidate measurement.");

      return previous;
    }

    const startedAt = clock();

    if (startedAt < now || startedAt >= EXPIRES)
      return yield* fail("The candidate replay window closed before dispatch.");

    const page = yield* Effect.tryPromise({
      try: (signal) => search(request, signal),
      catch: () => fail("The pinned candidate Worker request failed after this slot was reserved."),
    }).pipe(Effect.timeout("4 seconds"));

    const reply = yield* decode(
      {
        version: c.version,
        windowStart: c.windowStart,
        index: c.index,
        buyerSha256: c.buyerSha256,
        slot: c.slot,
        challenge: c.challenge,
        requestSha256,
        workerVersion,
        startedAt,
        finishedAt: clock(),
        result: page,
      },
      strict,
    );

    if (
      reply.finishedAt >= EXPIRES ||
      reply.result.hits.length > Math.min(request.spec.hitsPerPage, reply.result.nbHits)
    )
      return yield* fail("Candidate Worker result exceeded the page or observation bounds.");
    yield* read(() => storage.publish(reply));

    return reply;
  });
}
