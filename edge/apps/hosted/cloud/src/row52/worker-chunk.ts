import { Effect, Result } from "effect";
import { admitRow52Slot, finish } from "../crawl-budget/authority.ts";
import type { Completion } from "../crawl-budget/protocol.ts";
import { type NativeArchive, sha256 } from "../native-archive/body.ts";
import type { NativeAttempt } from "../native-archive/contract.ts";
import { readNativeAttempt } from "../native-archive/reader.ts";
import { storeNativeDocument } from "../native-archive/store.ts";
import { acquireRow52Chunk } from "./acquisition.ts";
import { refuse } from "./closure.ts";
import type { Row52Slot } from "./slot.ts";

type Demand = Pick<Row52Slot, "day" | "runId" | "ordinal" | "before">;

type Send = (url: string, init: RequestInit) => Promise<Response>;

async function documentBytes(response: Response) {
  const reader = response.body?.getReader();

  if (!reader) throw new Error("Row52 returned an empty body.");
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    while (true) {
      const part = await reader.read();

      if (part.done) break;
      size += part.value.length;

      if (size > 8 * 1024 * 1024) throw new Error("Row52 exceeded the archive size limit.");
      chunks.push(part.value);
    }

    const length = response.headers.get("content-length");

    if (
      !size ||
      (length !== null && !response.headers.has("content-encoding") && length !== String(size))
    )
      throw new Error("Row52 returned an incomplete body.");

    return Buffer.concat(chunks, size);
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

function readSlot<E>(slot: Row52Slot, archive: NativeArchive<E>, send: Send) {
  return Effect.gen(function* () {
    const opening = performance.now();
    const { attempt, grant } = yield* admitRow52Slot(slot);

    if (grant.decision === "send") {
      let outcome: Completion["outcome"] = { kind: "unsent" };

      const capture = Effect.gen(function* () {
        if (
          performance.now() >= opening + grant.validForMs ||
          new Date().toISOString().slice(0, 10) !== slot.day
        )
          return yield* refuse("The Row52 grant expired before dispatch.");
        outcome = { kind: "unanswered" };

        const response = yield* Effect.tryPromise(() =>
          send(attempt.url, {
            method: "GET",
            redirect: "manual",
            cache: "no-store",
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(30_000),
          }),
        );

        const challenge = response.headers.get("cf-mitigated")?.toLowerCase() === "challenge";
        const retry = response.headers.get("retry-after");
        outcome = {
          kind: "response",
          status: response.status,
          challenge,
          retryAfter: retry && retry.length > 256 ? "invalid overlength Retry-After" : retry,
        };
        const media = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();

        if (
          response.status !== 200 ||
          response.redirected ||
          response.url !== attempt.url ||
          challenge ||
          media !== "application/json" ||
          response.headers.has("content-range")
        ) {
          yield* Effect.tryPromise(async () => response.body?.cancel());

          return yield* refuse("The Row52 response is ineligible for its native archive.");
        }

        const bytes = yield* Effect.tryPromise(() => documentBytes(response));

        const stored = yield* storeNativeDocument(
          attempt,
          { status: 200, contentType: media, sha256: sha256(bytes) },
          bytes,
          archive,
        );

        if (stored !== 204)
          return yield* refuse("The Row52 response could not be verified in the archive.");
      });

      const saved = yield* Effect.result(capture);

      if (!(yield* finish("cloudflare", { id: attempt.attemptId, outcome })))
        return yield* refuse("The Row52 budget completion conflicts with the recorded attempt.");

      if (Result.isFailure(saved)) return yield* Effect.fail(saved.failure);
    }

    // A denied, pending or ambiguous slot can only recover a completed matching document.
    const recovered = yield* readNativeAttempt(attempt, archive);

    if (recovered.kind !== "document")
      return yield* refuse("The Row52 slot has no recoverable document.");

    return { attempt, document: recovered };
  });
}

export function acquireRow52WorkerChunk<E>(
  demand: Demand,
  excludedLocationIds: readonly number[],
  archive: NativeArchive<E>,
  send: Send,
) {
  return Effect.gen(function* () {
    const receipts: {
      attempt: NativeAttempt;
      sha256: string;
      bytes: number;
      admittedAt: string;
      finishedAt: string;
    }[] = [];

    let index = 0;

    const chunk = yield* acquireRow52Chunk(
      demand.before,
      excludedLocationIds,
      1,
      demand.ordinal,
      (request) =>
        readSlot(
          { ...demand, index: index++, url: request.url, localYards: request.localYards },
          archive,
          send,
        ).pipe(
          Effect.map(({ attempt, document }) => {
            receipts.push({
              attempt,
              sha256: document.sha256,
              bytes: document.bytes.byteLength,
              admittedAt: document.admittedAt,
              finishedAt: document.finishedAt,
            });

            return document.bytes;
          }),
        ),
    );

    return { ...chunk, receipts };
  });
}
