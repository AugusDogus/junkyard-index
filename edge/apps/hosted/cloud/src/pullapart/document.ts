import {
  isPullapartRequest,
  type PullapartRequest,
} from "@junkyard-index/crawlers/pullapart-request";
import { Effect } from "effect";
import { admissionFor, complete, reserve, type PullapartBudgetDeferred } from "./budget.ts";
import type { Admission, Completion } from "../crawl-budget/protocol.ts";
import {
  failure,
  receiptStore,
  type ReceiptBucket,
  type PullapartDocumentError,
  type Stored,
} from "./receipt.ts";
import { receiveDocument, type Send } from "./transport.ts";

type Journal = ReturnType<typeof receiptStore>;

type Port<R> = {
  reserve: (
    attempt: Admission,
    day: string,
  ) => Effect.Effect<number, PullapartDocumentError | PullapartBudgetDeferred, R>;
  complete: (completion: Completion) => Effect.Effect<boolean, PullapartDocumentError, R>;
  send: Send;
  mono: () => number;
  wall: () => number;
};

const validate = (day: string, request: PullapartRequest) =>
  isPullapartRequest(request) &&
  /^\d{4}-\d{2}-\d{2}$/u.test(day) &&
  Number.isFinite(Date.parse(day)) &&
  new Date(day).toISOString().slice(0, 10) === day
    ? Effect.void
    : Effect.fail(failure("Invalid Pull-A-Part crawl day or request descriptor."));

const accepted = (stored: Stored) => {
  const { outcome, rejection } = stored.observation;

  if (rejection !== null || outcome.kind !== "response")
    return Effect.fail(
      failure(
        `Pull-A-Part attempt ended with ${rejection ?? "unanswered"}${outcome.kind === "response" ? " (HTTP " + outcome.status + ")" : ""}. Retain previous inventory.`,
      ),
    );

  return Effect.succeed({ request: stored.request, status: outcome.status, body: stored.body });
};

const archived = Effect.fnUntraced(function* (
  journal: Journal,
  day: string,
  request: PullapartRequest,
) {
  yield* validate(day, request);
  const id = yield* journal.intent(false);
  const stored = yield* journal.prior(id);

  if (!stored)
    return yield* failure(
      "Pull-A-Part capture missing from the archive. The source was not contacted.",
    );
  yield* journal.close(stored.seal, false);

  return yield* accepted(stored);
});

export function readDocument<R>(
  journal: Journal,
  day: string,
  mode: "live" | "archive",
  request: PullapartRequest,
  port: Port<R>,
) {
  if (mode === "archive") return archived(journal, day, request);

  return Effect.gen(function* () {
    yield* validate(day, request);
    const id = yield* journal.intent(true);
    let stored = yield* journal.prior(id);

    if (!stored) {
      if (new Date(port.wall()).toISOString().slice(0, 10) !== day)
        return yield* failure("Pull-A-Part sends require the current UTC crawl day.");
      const started = port.mono();
      const validFor = yield* port.reserve(admissionFor(id, request), day);

      const response = yield* Effect.tryPromise({
        try: () =>
          receiveDocument(request, started + validFor, port.mono, (url, init) => {
            if (new Date(port.wall()).toISOString().slice(0, 10) !== day)
              return Promise.reject(new Error("Pull-A-Part crawl day ended."));

            return port.send(url, init);
          }),
        catch: () =>
          failure("Ambiguous Pull-A-Part dispatch. Reconcile the charged attempt before retrying."),
      });

      stored = yield* journal.save(id, response);
    }

    if (!(yield* port.complete({ id, outcome: stored.observation.outcome })))
      return yield* failure(
        "Shared authority could not confirm this Pull-A-Part receipt. Reconcile its outstanding attempt.",
      );
    yield* journal.close(stored.seal, true);

    return yield* accepted(stored);
  }).pipe(Effect.uninterruptible);
}

export const pullapartDocument = (
  bucket: ReceiptBucket,
  day: string,
  mode: "live" | "archive",
  request: PullapartRequest,
) =>
  readDocument(receiptStore(bucket, day, request), day, mode, request, {
    reserve,
    complete,
    send: fetch,
    mono: () => performance.now(),
    wall: Date.now,
  });

export const archivePullapartDocument = (
  bucket: ReceiptBucket,
  day: string,
  request: PullapartRequest,
) => archived(receiptStore(bucket, day, request), day, request);
