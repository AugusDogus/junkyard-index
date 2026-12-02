import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { admitTulsaPair } from "../crawl-budget/authority.ts";
import { databaseTime } from "../crawl-budget/clock.ts";
import { type NativeArchive, sha256 } from "../native-archive/body.ts";
import { readNativeAttempt } from "../native-archive/reader.ts";
import { storeNativeDocument } from "../native-archive/store.ts";
import { tulsaNativeAttempt } from "./native-identity.ts";
import { receiveTulsa, type TulsaOrigin } from "./origin.ts";
import { registerTulsaDemand, type TulsaDemand, type TulsaPeer } from "./pairing.ts";
import { finishTulsaSlot } from "./receipts.ts";

const headers = { "cache-control": "private, no-store" };
const empty = (status: 202 | 409) => ({ status }) as const;

export function acquireTulsaDocument<E>(
  demand: typeof TulsaDemand.Type,
  peer: TulsaPeer & { readonly runId: string },
  archive: NativeArchive<E>,
  origin: TulsaOrigin,
  time = databaseTime,
) {
  return Effect.gen(function* () {
    const bound = yield* registerTulsaDemand(demand, peer, time);

    if (bound.state !== "paired") return empty(bound.state === "waiting" ? 202 : 409);
    const attempt = tulsaNativeAttempt(demand, bound.ordinaryRun, bound.attempt);

    let digest = bound.sha256,
      size = bound.bytes;

    if (digest === null) {
      if (peer.side !== "cloudflare") return empty(202);
      const started = origin.mono();

      const grant = yield* admitTulsaPair(
        {
          id: attempt.attemptId,
          source: attempt.source,
          destination: {
            kind: "group",
            method: attempt.method,
            localYards: attempt.localYards,
            url: new URL(attempt.url),
          },
          native: {
            runId: attempt.runId,
            logicalKeySha256: attempt.logicalKeySha256,
            requestBodySha256: attempt.requestBodySha256,
          },
        },
        { day: demand.day, ordinal: demand.ordinal, workerStart: peer.startedAt },
        time,
      );

      if (grant.decision !== "send") return empty(202);
      const sentAt = origin.wall();
      const remaining = Math.min(20_000 - (origin.mono() - started), bound.expiresAt - sentAt);
      const deadline = AbortSignal.timeout(Math.max(0, Math.floor(remaining)));

      const received = yield* Effect.promise((signal) =>
        receiveTulsa(
          demand.url,
          started + grant.validForMs,
          bound.expiresAt,
          AbortSignal.any([signal, deadline]),
          origin,
        ),
      );

      const receivedAt = origin.wall();
      const bytes = received.bytes;

      // The source's receipt closes only after conditional R2 creation and exact readback.
      if (bytes) {
        digest = sha256(bytes);
        size = bytes.byteLength;

        const stored = yield* storeNativeDocument(
          attempt,
          { status: 200, contentType: "text/html", sha256: digest },
          bytes,
          archive,
        );

        if (stored !== 204) digest = null;
      }

      const receipt =
        digest && size !== null ? { bytes: size, sha256: digest, sentAt, receivedAt } : null;

      const closed = yield* finishTulsaSlot(
        { demand, completion: { id: attempt.attemptId, outcome: received.outcome }, receipt },
        time,
      );

      if (!closed || !receipt) return empty(409);
    }

    // Read with the same physical identity for either peer. A Vercel reader cannot acquire.
    const saved = yield* readNativeAttempt(attempt, archive);

    if (saved.kind !== "document" || saved.sha256 !== digest || saved.bytes.length !== size)
      return empty(409);
    const sql = yield* SqlClient.SqlClient;

    const current =
      yield* sql`SELECT FROM crawl_budget.tulsa_day d JOIN crawl_budget.tulsa_slot s USING(day)
      WHERE d.day=${demand.day}::date AND d.mode='paired' AND d.ordinary_run=${attempt.runId}::uuid
      AND d.quarantine IS NULL AND d.worker_start=${bound.workerStart} AND s.ordinal=${demand.ordinal}
      AND s.url=${demand.url} AND s.attempt=${attempt.attemptId}::uuid AND s.sha256=${digest} AND s.bytes=${size}`;

    if (!current.length || (yield* time) >= bound.expiresAt) return empty(409);

    return {
      status: 200 as const,
      bytes: saved.bytes,
      runId: attempt.runId,
      attemptId: attempt.attemptId,
      sha256: saved.sha256,
    };
  });
}

export function tulsaDocument<E>(
  demand: typeof TulsaDemand.Type,
  peer: TulsaPeer & { readonly runId: string },
  archive: NativeArchive<E>,
  origin: TulsaOrigin,
  time = databaseTime,
) {
  return acquireTulsaDocument(demand, peer, archive, origin, time).pipe(
    Effect.map((result) => {
      if (result.status !== 200)
        return HttpServerResponse.empty({ status: result.status, headers });

      return HttpServerResponse.uint8Array(result.bytes, {
        headers: {
          ...headers,
          "cache-control": "private, no-store, no-transform",
          "content-type": "text/html; charset=utf-8",
          "content-length": String(result.bytes.length),
          "x-tulsa-day": demand.day,
          "x-tulsa-ordinal": String(demand.ordinal),
          "x-tulsa-url": demand.url,
          "x-tulsa-run": result.runId,
          "x-tulsa-attempt": result.attemptId,
          "x-tulsa-sha256": result.sha256,
        },
      });
    }),
  );
}
