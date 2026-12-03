import { documentPath } from "../native-archive/access.ts";
import { nativeAuthority } from "../native-archive/authority.ts";
import type { NativeAttempt } from "../native-archive/contract.ts";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { admit, finish } from "../crawl-budget/authority.ts";
import type { Completion } from "../crawl-budget/protocol.ts";
import { type NativeArchive, sha256 } from "../native-archive/body.ts";
import { readPartsGalore } from "./reader.ts";
import { storeNativeDocument } from "../native-archive/store.ts";
import { previousSourceCensus } from "../publication/baseline.ts";
import {
  type PartsGaloreDemand,
  partsGalore,
  partsGaloreAttempt,
  partsGaloreAttemptOutcome,
  partsGaloreEnrollment,
} from "./day.ts";

const privateHeaders = { "cache-control": "private, no-store, no-transform" };

const empty = (status: number, headers = {}) =>
  HttpServerResponse.empty({ status, headers: { ...privateHeaders, ...headers } });

type Document = NonNullable<Effect.Success<ReturnType<typeof readPartsGalore<never>>>>;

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

    const bytes = yield* archive.readIfSize(documentPath(attempt), document.bytes);

    if (!bytes || bytes.byteLength !== document.bytes || sha256(bytes) !== document.sha256)
      return false;

    return yield* finish(attempt.stack, { id: attempt.attemptId, outcome: acceptedOutcome });
  });
}

const sharedResponse = (document: Document) =>
  HttpServerResponse.uint8Array(document.bytes, {
    headers: {
      ...privateHeaders,
      "content-type": "application/octet-stream",
      "x-partsgalore-attempt": document.attemptId,
      "x-partsgalore-sha256": document.sha256,
      "x-origin-status": "200",
    },
  });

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

function rejectedOrigin(status: number, retry: string | null) {
  const headers = new Headers({ "x-origin-status": String(status) });

  if (retry && retry.length <= 256) headers.set("retry-after", retry);

  return empty(status === 429 ? 429 : 502, Object.fromEntries(headers));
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

export function ordinaryPartsGalore<E>(
  demand: typeof PartsGaloreDemand.Type,
  archive: NativeArchive<E>,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  return Effect.gen(function* () {
    const day = Date.parse(demand.day + "T00:00:00Z");

    if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== demand.day)
      return empty(400);
    const enrollment = yield* partsGaloreEnrollment(demand.day);

    if (!enrollment || enrollment.runId !== demand.runId) return empty(409);
    const existing = yield* readPartsGalore(enrollment, archive);

    if (existing) return sharedResponse(existing);
    const a = partsGaloreAttempt(enrollment);
    const previous = yield* partsGaloreAttemptOutcome(a.attemptId);

    if (previous) {
      if (previous.kind === "pending") {
        yield* recoverPendingDocument(a, archive);
        const recovered = yield* readPartsGalore(enrollment, archive);

        return recovered ? sharedResponse(recovered) : empty(425);
      }

      if (previous.kind === "unanswered") return empty(504);

      return rejectedOrigin(previous.status, previous.retryAfter);
    }

    if (new Date().toISOString().slice(0, 10) !== demand.day) return empty(409);

    const prior = yield* previousSourceCensus("partsgalore");

    if (
      prior.runId !== enrollment.previousRunId ||
      prior.digest !== enrollment.previousDigest ||
      prior.publishedAt !== enrollment.previousPublishedAt ||
      prior.accepted !== enrollment.previousAccepted
    )
      return empty(409);

    const start = performance.now();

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

    if (grant.decision !== "send") return empty(409);
    let outcome: Completion["outcome"] = { kind: "unanswered" };

    const result = yield* Effect.gen(function* () {
      if (
        performance.now() >= start + grant.validForMs ||
        new Date().toISOString().slice(0, 10) !== demand.day
      )
        return empty(409);

      const r = yield* Effect.tryPromise(() =>
        send(a.url, {
          method: "GET",
          redirect: "manual",
          cache: "no-store",
          signal: AbortSignal.timeout(20_000),
          headers: { "user-agent": "JunkyardIndex/1.0", accept: "text/html" },
        }),
      );

      const observed = originOutcome(r);
      outcome = observed;

      if (r.headers.get("cf-mitigated")?.toLowerCase() === "challenge" || !completeHtml(r)) {
        yield* Effect.tryPromise(async () => r.body?.cancel());

        return rejectedOrigin(r.status, r.headers.get("retry-after"));
      }

      const bytes = yield* Effect.tryPromise(() => readCompleteHtml(r));
      outcome = acceptedOutcome;

      return (yield* storeNativeDocument(
        a,
        { status: 200, contentType: "text/html", sha256: sha256(bytes) },
        bytes,
        archive,
      )) === 204
        ? null
        : empty(503);
    }).pipe(Effect.catch(() => Effect.succeed(empty(503))));

    if (!(yield* finish(a.stack, { id: a.attemptId, outcome }))) return empty(409);

    if (result) return result;
    const sealed = yield* readPartsGalore(enrollment, archive);

    return sealed ? sharedResponse(sealed) : empty(503);
  });
}
