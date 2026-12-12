import { singleCatalogSources } from "@junkyard-index/crawlers/single-catalog-source";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { admit, finish } from "../crawl-budget/authority.ts";
import type { Completion, GroupAdmission } from "../crawl-budget/protocol.ts";
import { archiveNativeBytes, type NativeArchive, sha256 } from "../native-archive/body.ts";
import { type NativeAttempt, uuid, validAttempt } from "../native-archive/contract.ts";
import { readNativeAttempt } from "../native-archive/reader.ts";
import { storeNativeDocument } from "../native-archive/store.ts";

const { url, yard, maximumBytes } = singleCatalogSources.army;
const source = "army";
const stack = "cloudflare";
const noStore = { "cache-control": "private, no-store, no-transform" };
const empty = (status: number) => HttpServerResponse.empty({ status, headers: noStore });
const today = () => new Date().toISOString().slice(0, 10);

export const ArmyAcquisitionDemand = Schema.Struct({
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  runId: uuid,
});

type ArmyAcquisitionDemand = typeof ArmyAcquisitionDemand.Type;

function attempt({ day, runId }: ArmyAcquisitionDemand): NativeAttempt {
  // All run IDs for one UTC date share the same permanent admission ID.
  // Only the winning run can recover the associated immutable response.
  const id = sha256("army/v1/" + day);

  return {
    attemptId: `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}`,
    stack,
    source,
    day,
    runId,
    logicalKeySha256: sha256(JSON.stringify([source, day, runId, url])),
    method: "GET",
    url,
    localYards: [yard.code],
    requestBodySha256: sha256(""),
  };
}

function owns<E>(
  day: string,
  archive: Pick<NativeArchive<E>, "readIfSize">,
  trigger: "ordinary" | "cron" = "ordinary",
) {
  const owner = { day, source, yard: yard.code, stack };
  const expected = Buffer.from(JSON.stringify(trigger === "cron" ? { ...owner, trigger } : owner));

  return archive
    .readIfSize(`ownership/army/v1/${day}/${yard.code}`, expected.length)
    .pipe(Effect.map((stored) => stored !== null && expected.equals(stored)));
}

const clockPath = (a: NativeAttempt) => `archive/army/${a.day}/${a.runId}/dispatch`;

// Fixed-width decimal fields make an exact bounded read possible with the shared archive.
const clockBytes = 50;

const readClock = (body: Uint8Array | null, day: string) => {
  const raw = body && new TextDecoder().decode(body);

  if (!raw || !/^\d{16}\n\d{16}\n\d{16}$/.test(raw)) return null;
  const [sentAt, receivedAt, finishedAt] = raw.split("\n").map(Number);

  if (
    sentAt === undefined ||
    receivedAt === undefined ||
    finishedAt === undefined ||
    !Number.isSafeInteger(sentAt) ||
    !Number.isSafeInteger(receivedAt) ||
    !Number.isSafeInteger(finishedAt) ||
    sentAt < Date.parse(day + "T00:00:00Z") ||
    finishedAt >= Date.parse(day + "T00:00:00Z") + 86_400_000 ||
    sentAt > receivedAt ||
    receivedAt > finishedAt
  )
    return null;

  return { sentAt, receivedAt, finishedAt };
};

export function recoverArmyDocument<E>(demand: ArmyAcquisitionDemand, archive: NativeArchive<E>) {
  return Effect.gen(function* () {
    const a = attempt(demand);

    if (
      !validAttempt(a) ||
      !(
        (yield* owns(a.day, archive)) ||
        (a.runId === a.attemptId && (yield* owns(a.day, archive, "cron")))
      )
    )
      return empty(409);
    const record = yield* readNativeAttempt(a, archive);
    const clocks = readClock(yield* archive.readIfSize(clockPath(a), clockBytes), a.day);

    if (record.kind !== "document" || !clocks) return empty(409);

    return HttpServerResponse.uint8Array(record.bytes, {
      headers: {
        ...noStore,
        "content-type": "text/html",
        "x-army-attempt": a.attemptId,
        "x-army-day": a.day,
        "x-army-run": a.runId,
        "x-army-sha256": record.sha256,
        "x-army-sent-at": String(clocks.sentAt),
        "x-army-received-at": String(clocks.receivedAt),
        "x-army-finished-at": String(clocks.finishedAt),
      },
    });
  }).pipe(Effect.catch(() => Effect.succeed(empty(409))));
}

async function catalogBytes(response: Response) {
  const reader = response.body?.getReader();

  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;

  try {
    for (;;) {
      const read = await reader.read();

      if (read.done) break;
      bytes += read.value.byteLength;

      if (bytes > maximumBytes) return null;
      chunks.push(read.value);
    }

    const length = response.headers.get("content-length");

    return bytes &&
      (length === null || response.headers.has("content-encoding") || length === String(bytes))
      ? Buffer.concat(chunks, bytes)
      : null;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export function ordinaryArmyDocument<E>(
  demand: ArmyAcquisitionDemand,
  archive: NativeArchive<E>,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  return Effect.gen(function* () {
    const a = attempt(demand);

    if (!validAttempt(a) || a.day !== today() || !(yield* owns(a.day, archive))) return empty(409);

    const request: GroupAdmission = {
      id: a.attemptId,
      source,
      destination: { kind: "group", url: new URL(url), method: "GET", localYards: a.localYards },
      native: {
        runId: a.runId,
        logicalKeySha256: a.logicalKeySha256,
        requestBodySha256: a.requestBodySha256,
      },
    };

    const opening = performance.now();
    const grant = yield* admit(stack, request, undefined, a.day);

    if (grant.decision !== "send") return empty(409);
    let outcome: Completion["outcome"] = { kind: "unsent" };

    const saved = yield* Effect.gen(function* () {
      if (performance.now() >= opening + grant.validForMs || a.day !== today()) return false;
      const sentAt = Date.now();
      outcome = { kind: "unanswered" };

      const response = yield* Effect.tryPromise(() =>
        send(url, {
          method: "GET",
          redirect: "manual",
          cache: "no-store",
          signal: AbortSignal.timeout(20_000),
          headers: { "user-agent": "JunkyardIndex/1.0", accept: "text/html" },
        }),
      );

      const receivedAt = Date.now();
      const retry = response.headers.get("retry-after");
      const challenge = response.headers.get("cf-mitigated")?.toLowerCase() === "challenge";

      outcome = {
        kind: "response",
        status: response.status,
        challenge,
        retryAfter: retry && retry.length > 256 ? "invalid overlength Retry-After" : retry,
      };

      if (
        response.status !== 200 ||
        response.redirected ||
        response.url !== url ||
        challenge ||
        response.headers.has("content-range") ||
        response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/html"
      ) {
        yield* Effect.tryPromise(async () => response.body?.cancel());

        return false;
      }

      const bytes = yield* Effect.tryPromise(() => catalogBytes(response));

      if (!bytes) return false;

      const clocks = Buffer.from(
        [sentAt, receivedAt, Date.now()].map((at) => String(at).padStart(16, "0")).join("\n"),
      );

      if (!readClock(clocks, a.day)) return false;

      const stored = yield* storeNativeDocument(
        a,
        { status: 200, contentType: "text/html", sha256: sha256(bytes) },
        bytes,
        archive,
      );

      return (
        stored === 204 && (yield* archiveNativeBytes(archive, clockPath(a), clocks, sha256(clocks)))
      );
    }).pipe(Effect.catch(() => Effect.succeed(false)));

    // Publish only after the native body, physical witness and budget completion
    // agree. An interrupted dispatch holds the same attempt for reconciliation.
    if (!(yield* finish(stack, { id: a.attemptId, outcome })) || !saved) return empty(409);

    return yield* recoverArmyDocument(demand, archive);
  });
}
