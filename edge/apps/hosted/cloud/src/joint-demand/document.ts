import type { PullapartRequest } from "@junkyard-index/crawlers/pullapart-request";
import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { finish } from "../crawl-budget/authority.ts";
import { type NativeArchive, sha256 } from "../native-archive/body.ts";
import type { NativeAttempt } from "../native-archive/contract.ts";
import { readNativeAttempt } from "../native-archive/reader.ts";
import { storeNativeDocument } from "../native-archive/store.ts";
import { PullapartBudgetDeferred } from "../pullapart/budget.ts";
import { failure } from "../pullapart/receipt.ts";
import { receiveDocument, type Send } from "../pullapart/transport.ts";
import { claimPullapart, type Caller } from "./claim.ts";
import { jointBinding, type JointReply } from "./protocol.ts";

function readWinner<E>(attempt: NativeAttempt, archive: NativeArchive<E>) {
  return Effect.gen(function* () {
    const saved = yield* readNativeAttempt(attempt, archive);

    if (saved.kind === "observation")
      return yield* failure("Pull-A-Part requires the verified private response bytes.");
    const bytes = saved.kind === "negative" ? new Uint8Array() : saved.bytes;
    const sql = yield* SqlClient.SqlClient;

    const confirmed =
      yield* sql`SELECT 1 FROM crawl_budget.pullapart_day d JOIN crawl_budget.pullapart_slot s USING(day)
      WHERE d.day=${attempt.day}::date AND d.mode='paired' AND d.worker_run=${attempt.runId}::uuid
      AND s.attempt_id=${attempt.attemptId}::uuid AND s.logical_key=${attempt.logicalKeySha256} AND s.accepted`;

    if (!confirmed.length)
      return yield* failure(
        "Pull-A-Part response is fenced or unsealed. Preserve the source checkpoint.",
      );

    return {
      kind: "document" as const,
      attemptId: attempt.attemptId,
      workerRunId: attempt.runId,
      status: saved.kind === "negative" ? (404 as const) : (200 as const),
      observedAt: saved.finishedAt,
      bytes,
      sha256: sha256(bytes),
    };
  });
}

export function jointDocument<E>(
  day: string,
  request: PullapartRequest,
  caller: Caller,
  archive: NativeArchive<E>,
  send: Send = fetch,
) {
  return Effect.gen(function* () {
    const started = performance.now();
    const claim = yield* claimPullapart(jointBinding(day, request), caller);

    if (claim.kind === "waiting" || claim.kind === "fenced") return { kind: claim.kind };

    if (claim.kind === "read") return yield* readWinner(claim.attempt, archive);
    const { attempt } = claim;
    let media = "";

    const received = yield* Effect.tryPromise({
      try: () =>
        receiveDocument(
          request,
          started + claim.validForMs,
          () => performance.now(),
          async (url, init) => {
            if (new Date().toISOString().slice(0, 10) !== day)
              throw Error("Pull-A-Part UTC day ended before dispatch.");
            const response = await send(url, init);
            media =
              response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

            return response;
          },
        ),
      catch: () =>
        failure(
          "Pull-A-Part origin attempt is ambiguous. Reconcile its permanent charge before retrying.",
        ),
    });

    const { outcome, rejection } = received.observation;
    let accepted = rejection === null;

    if (accepted && outcome.kind === "response" && outcome.status === 200) {
      const bytes = new TextEncoder().encode(received.body);
      accepted =
        (yield* storeNativeDocument(
          attempt,
          { status: 200, contentType: media, sha256: sha256(bytes) },
          bytes,
          archive,
        )) === 204;
    }

    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const locked =
          yield* sql`SELECT mode FROM crawl_budget.pullapart_day WHERE day=${day}::date FOR UPDATE`;

        if (!locked.length || !(yield* finish("cloudflare", { id: attempt.attemptId, outcome })))
          return yield* failure(
            "Pull-A-Part shared authority could not close the charged attempt.",
          );
        yield* sql`UPDATE crawl_budget.pullapart_slot SET accepted=${accepted} WHERE attempt_id=${attempt.attemptId}::uuid AND accepted IS NULL`;
      }),
    );

    return accepted ? yield* readWinner(attempt, archive) : { kind: "fenced" as const };
  }).pipe(Effect.uninterruptible);
}

export function workerDocument(request: PullapartRequest, result: JointReply) {
  return Effect.gen(function* () {
    if (result.kind === "waiting")
      return yield* new PullapartBudgetDeferred({
        retryAt: (yield* Clock.currentTimeMillis) + 1000,
        pacingMs: 0,
      });

    if (result.kind !== "document")
      return yield* failure(
        "Pull-A-Part joint demand is fenced. Reconcile its ordinary run and physical receipt.",
      );

    return {
      request,
      body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.bytes),
      status: result.status,
    };
  });
}

export function archivedJointDocument<E>(
  day: string,
  workerRunId: string,
  request: PullapartRequest,
  archive: NativeArchive<E>,
) {
  return Effect.gen(function* () {
    const b = jointBinding(day, request);
    const sql = yield* SqlClient.SqlClient;

    const [row] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ id: Schema.String, run: Schema.String })]),
    )(
      yield* sql`SELECT s.attempt_id::text AS id,d.worker_run::text AS run FROM crawl_budget.pullapart_slot s JOIN crawl_budget.pullapart_day d USING(day)
        WHERE day=${day}::date AND d.worker_run=${workerRunId}::uuid AND logical_key=${b.logicalKeySha256} AND locator_sha256=${b.locatorSha256} AND accepted AND d.mode='paired'`,
    );

    const document = yield* readWinner(
      { ...b, stack: "cloudflare", runId: row.run, attemptId: row.id },
      archive,
    );

    return yield* workerDocument(request, document);
  });
}
