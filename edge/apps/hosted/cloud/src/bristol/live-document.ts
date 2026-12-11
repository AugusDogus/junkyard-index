import { Effect } from "effect";
import { isBristolDestination } from "@junkyard-index/crawlers/alshned";
import { ReceiptUnavailable } from "@junkyard-index/crawlers/bristol-census";
import type { Admission, Completion } from "../crawl-budget/protocol.ts";
import { receiveBristol, type Received } from "./transport.ts";

type Read<A> = Effect.Effect<A, ReceiptUnavailable>;

export interface DocumentJournal {
  intent: Read<string>;
  prior: (id: string) => Read<Received | null>;
  save: (id: string, received: Received) => Read<void>;
}

interface LiveReader {
  admit: (
    attempt: Admission,
  ) => Read<{ decision: "send"; validForMs: number } | { decision: "defer" }>;
  finish: (completion: Completion, received: Received) => Read<boolean>;
  now: () => number;
  send: (url: string, init: RequestInit) => Promise<Response>;
}

export function liveDocument(
  ordinal: number,
  url: string,
  journal: DocumentJournal,
  reader: LiveReader,
) {
  const fail = (message: string) => new ReceiptUnavailable({ ordinal, url, message });

  return Effect.gen(function* () {
    if (!isBristolDestination(url)) return yield* fail("Refused URL outside Bristol inventory.");
    const id = yield* journal.intent;
    let received = yield* journal.prior(id);

    if (received === null) {
      const start = reader.now();

      const permit = yield* reader.admit({
        id,
        source: "alshned",
        destination: { kind: "inventory", localYard: "bristol", url: new URL(url) },
      });

      if (permit.decision !== "send")
        return yield* fail(
          `Shared budget deferred Bristol attempt ${id}. Keep its intent and inspect capacity, cooldown and any open charge before retrying.`,
        );
      received = yield* Effect.tryPromise({
        try: () => receiveBristol(url, start + permit.validForMs, reader.now, reader.send),
        catch: () =>
          fail(`Uncertain Bristol dispatch ${id}. Reconcile its charge before another send.`),
      });
      yield* journal.save(id, received);
    }

    if (!(yield* reader.finish({ id, outcome: received.observation.outcome }, received)))
      return yield* fail(
        `Bristol completion conflicts with charged attempt ${id}. Reconcile its immutable receipt.`,
      );

    if (received.observation.rejection !== null)
      return yield* fail(
        `Bristol attempt ${id} ended with ${received.observation.rejection}. Retain previous inventory.`,
      );

    return received.html;
  }).pipe(Effect.uninterruptible);
}
