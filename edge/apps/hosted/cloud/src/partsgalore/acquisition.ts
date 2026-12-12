import { nativeAuthority } from "../native-archive/authority.ts";
import type { NativeAttempt } from "../native-archive/contract.ts";
import { documentPath } from "../native-archive/access.ts";
import type { CrawlReport } from "@junkyard-index/crawl-evidence";
import { Clock, Effect } from "effect";
import { admit, finish } from "../crawl-budget/authority.ts";
import type { Completion } from "../crawl-budget/protocol.ts";
import { type NativeArchive, sha256 } from "../native-archive/body.ts";
import { storeNativeDocument } from "../native-archive/store.ts";
import { previousSourceCensus } from "../publication/baseline.ts";
import { conflict } from "../publication/source-policy.ts";
import { requireRunnableSource } from "../source-pause.ts";
import {
  partsGalore,
  partsGaloreAttempt,
  partsGaloreEnrollment,
  type PartsGaloreDemand,
} from "./day.ts";
import { readPartsGalore } from "./reader.ts";

const acceptedOutcome = {
  kind: "response",
  status: 200,
  challenge: false,
  retryAfter: null,
} as const;

function recoverPendingDocument<E>(
  attempt: NativeAttempt,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) {
  return Effect.gen(function* () {
    const authority = yield* nativeAuthority;
    const document = yield* authority.pendingDocument(attempt);

    if (
      !document ||
      document.status !== 200 ||
      document.contentType !== "text/html" ||
      document.bytes < 1 ||
      document.bytes > partsGalore.maximumBytes
    )
      return false;

    const bytes = yield* archive.readIfSize(documentPath(attempt, document.sha256), document.bytes);

    if (!bytes || bytes.byteLength !== document.bytes || sha256(bytes) !== document.sha256)
      return false;

    return yield* finish(attempt.stack, { id: attempt.attemptId, outcome: acceptedOutcome });
  });
}

async function readCompleteHtml(response: Response) {
  const length = response.headers.get("content-length");
  const compressed = response.headers.has("content-encoding");
  const declared = length === null || compressed ? null : Number(length);

  if (
    declared !== null &&
    (!Number.isSafeInteger(declared) || declared < 1 || declared > partsGalore.maximumBytes)
  ) {
    await response.body?.cancel();
    throw new Error("Parts Galore returned an invalid or over-limit document length.");
  }

  const stream = response.body?.getReader();

  if (!stream) throw new Error("Parts Galore returned an empty document.");
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    for (;;) {
      const part = await stream.read();

      if (part.done) break;
      size += part.value.length;

      if (size > partsGalore.maximumBytes)
        throw new Error("Parts Galore exceeded the retained document limit.");
      chunks.push(part.value);
    }
  } finally {
    await stream.cancel();
    stream.releaseLock();
  }

  if (!size || (declared !== null && declared !== size))
    throw new Error("Parts Galore returned an incomplete document.");

  return Buffer.concat(chunks, size);
}

function originOutcome(response: Response): Completion["outcome"] {
  const retryAfter = response.headers.get("retry-after");

  return {
    kind: "response",
    status: response.status,
    challenge: response.headers.get("cf-mitigated")?.toLowerCase() === "challenge",
    retryAfter: retryAfter && retryAfter.length > 256 ? "invalid Retry-After length" : retryAfter,
  };
}

function pagination(headers: Headers) {
  return [
    ...(headers.get("link") ?? "").matchAll(
      /(?:^|;)\s*rel\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^;,\s]+))/gi,
    ),
  ].some((relation) =>
    (relation[1] ?? relation[2] ?? relation[3] ?? "")
      .replace(/\\(.)/g, "$1")
      .split(/\s+/)
      .some((value) => /^(next|prev|first|last)$/i.test(value)),
  );
}

function completeHtml(response: Response) {
  return (
    response.status === 200 &&
    response.url === partsGalore.url &&
    !response.redirected &&
    !response.headers.has("content-range") &&
    !pagination(response.headers) &&
    response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "text/html"
  );
}

export function acquirePartsGalore<E>(
  demand: typeof PartsGaloreDemand.Type,
  archive: NativeArchive<E>,
  report: (report: typeof CrawlReport.Type, attemptId: string) => Effect.Effect<boolean>,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  return Effect.gen(function* () {
    const row = yield* partsGaloreEnrollment(demand.day);

    if (!row || row.runId !== demand.runId)
      return yield* conflict("Parts Galore has no matching enrolled run.");

    if (yield* readPartsGalore(row, archive)) return;
    const a = partsGaloreAttempt(row);

    if (yield* recoverPendingDocument(a, archive)) return;
    const now = yield* Clock.currentTimeMillis;

    if (
      new Date(now).toISOString().slice(0, 10) !== demand.day ||
      now < Date.parse(demand.day + "T07:00:00Z")
    )
      return yield* conflict("Parts Galore acquisition requires its open scheduled day.");
    yield* requireRunnableSource("partsgalore", now);
    const prior = yield* previousSourceCensus("partsgalore");

    if (
      prior.runId !== row.previousRunId ||
      prior.digest !== row.previousDigest ||
      prior.publishedAt !== row.previousPublishedAt ||
      prior.accepted !== row.previousAccepted
    )
      return yield* conflict("Parts Galore enrollment differs from its accepted predecessor.");
    const opening = performance.now();

    const grant = yield* admit(
      a.stack,
      {
        id: a.attemptId,
        source: a.source,
        destination: {
          kind: "group",
          url: new URL(a.url),
          method: "GET",
          localYards: a.localYards,
        },
        native: {
          runId: a.runId,
          logicalKeySha256: a.logicalKeySha256,
          requestBodySha256: a.requestBodySha256,
        },
      },
      undefined,
      demand.day,
    );

    if (grant.decision !== "send")
      return yield* conflict("Parts Galore has no new permit. Inspect its original dispatch.");
    let outcome: Completion["outcome"] = { kind: "unsent" };

    const saved = yield* Effect.gen(function* () {
      const sentAt = yield* Clock.currentTimeMillis;

      if (
        performance.now() >= opening + grant.validForMs ||
        sentAt < now ||
        new Date(sentAt).toISOString().slice(0, 10) !== demand.day
      )
        return false;
      outcome = { kind: "unanswered" };

      const response = yield* Effect.tryPromise(() =>
        send(a.url, {
          method: "GET",
          redirect: "manual",
          cache: "no-store",
          signal: AbortSignal.timeout(20_000),
          headers: { "user-agent": "JunkyardIndex/1.0", accept: "text/html" },
        }),
      ).pipe(Effect.catch(() => Effect.succeed(null)));

      if (response) outcome = originOutcome(response);

      const physical =
        outcome.kind === "response"
          ? { kind: outcome.kind, status: outcome.status, challenge: outcome.challenge }
          : { kind: "unanswered" as const };

      const recorded = yield* report(
        {
          id: a.attemptId,
          source: "partsgalore",
          stack: a.stack,
          rows: [
            {
              utcDay: Math.floor(sentAt / 86_400_000),
              host: new URL(a.url).hostname,
              yard: partsGalore.yard.code,
              transport: "http",
              outcome: physical,
              count: 1,
            },
          ],
        },
        a.attemptId,
      );

      if (!response) return false;

      if (
        !recorded ||
        physical.kind !== "response" ||
        physical.challenge ||
        !completeHtml(response)
      ) {
        yield* Effect.tryPromise(async () => response.body?.cancel());

        return false;
      }

      const bytes = yield* Effect.tryPromise(() => readCompleteHtml(response));

      return (
        (yield* storeNativeDocument(
          a,
          { status: 200, contentType: "text/html", sha256: sha256(bytes) },
          bytes,
          archive,
        )) === 204
      );
    }).pipe(Effect.catch(() => Effect.succeed(false)));

    if (!(yield* finish(a.stack, { id: a.attemptId, outcome })) || !saved)
      return yield* conflict(
        "Parts Galore has no completed catalog and dispatch report. Inspect the admitted attempt.",
      );
  });
}
