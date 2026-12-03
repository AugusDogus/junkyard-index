import type { CrawlReport } from "@junkyard-index/crawl-evidence";
import { singleCatalogSources } from "@junkyard-index/crawlers/single-catalog-source";
import { Clock, Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { admit, finish } from "../crawl-budget/authority.ts";
import type { Completion, GroupAdmission } from "../crawl-budget/protocol.ts";
import { archiveNativeBytes, type NativeArchive, sha256 } from "../native-archive/body.ts";
import { validAttempt } from "../native-archive/contract.ts";
import {
  type ArmyAcquisitionDemand,
  armyAttempt,
  armyAttemptId,
  armyClockPath,
  ownsArmyDay,
  readArmyClock,
  readArmyDocument,
} from "./army-document.ts";
import { requireRunnableSource } from "../source-pause.ts";
import { previousSourceCensus } from "../publication/baseline.ts";
import { conflict } from "../publication/source-policy.ts";
import { storeNativeDocument } from "../native-archive/store.ts";

export type ArmyReportWriter = (
  report: typeof CrawlReport.Type,
  attemptId: string,
) => Effect.Effect<boolean>;

const { url, maximumBytes, yard } = singleCatalogSources.army;
const source = "army";
const stack = "cloudflare";
const noStore = { "cache-control": "private, no-store, no-transform" };
const empty = (status: number) => HttpServerResponse.empty({ status, headers: noStore });
const today = () => new Date().toISOString().slice(0, 10);

export function recoverArmyDocument<E>(demand: ArmyAcquisitionDemand, archive: NativeArchive<E>) {
  return Effect.gen(function* () {
    const { record, clocks } = yield* readArmyDocument(demand, archive);

    return HttpServerResponse.uint8Array(record.bytes, {
      headers: {
        ...noStore,
        "content-type": "text/html",
        "x-army-attempt": record.attemptId,
        "x-army-day": record.day,
        "x-army-run": record.runId,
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
  return acquireDocument(demand, "ordinary", archive, send);
}

export function scheduledArmyDocument<E>(
  day: string,
  archive: NativeArchive<E>,
  writeReport: ArmyReportWriter,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  return Effect.gen(function* () {
    const demand = { day, runId: armyAttemptId(day) };

    if (!(yield* ownsArmyDay(day, archive, "cron")))
      return yield* conflict("Army has no native schedule ownership for " + day + ".");

    const recovered = yield* recoverArmyDocument(demand, archive);

    if (recovered.status === 200) return;

    const now = yield* Clock.currentTimeMillis;

    if (day !== new Date(now).toISOString().slice(0, 10) || now < Date.parse(day + "T07:00:00Z"))
      return yield* conflict(
        "Army can only acquire a catalog during its scheduled day. Inspect the original attempt.",
      );
    yield* requireRunnableSource("army", now);
    const prior = yield* previousSourceCensus("army");

    if (prior.publishedAt >= now)
      return yield* conflict(
        "Army has a newer candidate baseline. Reconcile the original publication.",
      );

    const result = yield* acquireDocument(demand, { writeReport }, archive, send);

    if (result.status !== 200)
      return yield* conflict(
        "Army's scheduled request has no verified catalog. Inspect the admitted attempt and shared budget.",
      );
  });
}

function acquireDocument<E>(
  demand: ArmyAcquisitionDemand,
  mode: "ordinary" | { writeReport: ArmyReportWriter },
  archive: NativeArchive<E>,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  return Effect.gen(function* () {
    const a = armyAttempt(demand);

    const trigger = mode === "ordinary" ? "ordinary" : "cron";

    if (!validAttempt(a) || a.day !== today() || !(yield* ownsArmyDay(a.day, archive, trigger)))
      return empty(409);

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
      const reportId = crypto.randomUUID();
      outcome = { kind: "unanswered" };

      const response = yield* Effect.tryPromise(() =>
        send(url, {
          method: "GET",
          redirect: "manual",
          cache: "no-store",
          signal: AbortSignal.timeout(20_000),
          headers: { "user-agent": "JunkyardIndex/1.0", accept: "text/html" },
        }),
      ).pipe(Effect.catch(() => Effect.succeed(null)));

      const receivedAt = Date.now();
      const challenge = response?.headers.get("cf-mitigated")?.toLowerCase() === "challenge";

      const physicalOutcome = response
        ? ({ kind: "response", status: response.status, challenge } as const)
        : ({ kind: "unanswered" } as const);

      if (physicalOutcome.kind === "response") {
        const retry = response?.headers.get("retry-after") ?? null;
        outcome = {
          ...physicalOutcome,
          retryAfter: retry && retry.length > 256 ? "invalid overlength Retry-After" : retry,
        };
      }

      const reported =
        mode === "ordinary" ||
        (yield* mode.writeReport(
          {
            id: reportId,
            source,
            stack,
            rows: [
              {
                utcDay: Math.floor(sentAt / 86_400_000),
                host: request.destination.url.hostname,
                yard: yard.code,
                transport: "http",
                outcome: physicalOutcome,
                count: 1,
              },
            ],
          },
          a.attemptId,
        ));

      if (!response) return false;

      if (
        !reported ||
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

      if (!readArmyClock(clocks, a.day)) return false;

      const stored = yield* storeNativeDocument(
        a,
        { status: 200, contentType: "text/html", sha256: sha256(bytes) },
        bytes,
        archive,
      );

      return (
        stored === 204 &&
        (yield* archiveNativeBytes(archive, armyClockPath(a), clocks, sha256(clocks)))
      );
    }).pipe(Effect.catch(() => Effect.succeed(false)));

    // Publish only after the native body, physical witness and budget completion
    // agree. An interrupted dispatch holds the same attempt for reconciliation.
    if (!(yield* finish(stack, { id: a.attemptId, outcome })) || !saved) return empty(409);

    return yield* recoverArmyDocument(demand, archive);
  });
}
