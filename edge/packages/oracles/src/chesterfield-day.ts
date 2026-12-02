import { readChesterfieldArchive } from "@junkyard-index/crawlers/chesterfield-archive";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CaptureFailed } from "./private-capture.ts";
import {
  type ChesterfieldRateJournal,
  decodeChesterfieldRateJournal,
  judgeChesterfieldRate,
} from "./chesterfield-rate.ts";

const yards = ["Richmond", "Fort Lee", "Southside"] as const;
const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const uuid = Schema.String.check(Schema.isUUID(4));
const time = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

const close = Schema.Struct({
  version: Schema.Literal(1),
  source: Schema.Literal("chesterfield"),
  day,
  legacyRunId: uuid,
  candidateRunId: uuid,
  sourceStartedAt: time,
  sourceClosedAt: time,
  ordinaryAcceptedAt: time,
  manifestSha256: digest,
  ordinarySha256: digest,
  baselineJournalSha256: digest,
  combinedJournalSha256: digest,
});

const legacyVehicle = Schema.Record(Schema.String, Schema.Json);

const ordinary = Schema.Struct({
  source: Schema.Literal("chesterfield"),
  legacyRunId: uuid,
  acceptedAt: time,
  status: Schema.Literal("accepted"),
  vehicles: Schema.Array(legacyVehicle),
  observedVins: Schema.Array(Schema.String),
  recordsProcessed: Schema.Natural,
  recordsRejected: Schema.Natural,
  duplicateVehicles: Schema.Natural,
});

const hash = (text: Uint8Array | string) => createHash("sha256").update(text).digest("hex");
const invalid = (message: string) => new CaptureFailed({ message });

function inputFile(root: string, name: string, expected: string, limit: number) {
  return Effect.tryPromise({
    try: async () => {
      const handle = await open(
        join(root, name),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );

      try {
        const stat = await handle.stat();

        if (!stat.isFile() || stat.size <= 0 || stat.size > limit) throw Error();
        const bytes = Buffer.alloc(stat.size + 1);
        let used = 0;

        while (used < bytes.length) {
          const data = await handle.read(bytes, used, bytes.length - used, used);

          if (data.bytesRead === 0) break;
          used += data.bytesRead;
        }

        if (used !== stat.size || hash(bytes.subarray(0, used)) !== expected) throw Error();

        return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
      } finally {
        await handle.close();
      }
    },
    catch: () =>
      invalid(
        "Missing, oversized or mismatched " +
          name +
          ". Restore the input named by the trusted daily close.",
      ),
  });
}

type RecordRow = typeof legacyVehicle.Type;

const rowYard = Schema.Literals(yards);
const isVin = Schema.is(Schema.String.check(Schema.isPattern(/^[A-HJ-NPR-Z0-9]{17}$/)));

function byVin(rows: readonly RecordRow[]) {
  return Effect.gen(function* () {
    const grouped = new Map<string, Map<string, RecordRow>>(yards.map((y) => [y, new Map()]));
    const seen = new Set<string>();

    for (const row of rows) {
      if (
        row.source !== "chesterfield" ||
        !isVin(row.vin) ||
        !Schema.is(rowYard)(row.locationCode) ||
        seen.has(row.vin)
      )
        return yield* invalid(
          "Duplicate or invalid Chesterfield vehicle ownership in the day publication.",
        );
      seen.add(row.vin);
      grouped.get(row.locationCode)?.set(row.vin, row);
    }

    return grouped;
  });
}

function compareChesterfieldVehicles(
  legacy: readonly RecordRow[],
  candidate: readonly RecordRow[],
) {
  return Effect.gen(function* () {
    const before = yield* byVin(legacy),
      after = yield* byVin(candidate);

    return yards.map((yard) => {
      const left = before.get(yard) ?? new Map<string, RecordRow>();
      const right = after.get(yard) ?? new Map<string, RecordRow>();

      let missing = 0,
        changed = 0,
        extra = 0;

      for (const [vin, old] of left) {
        const fresh = right.get(vin);

        if (!fresh) missing++;
        else if (!isDeepStrictEqual(old, fresh)) changed++;
      }

      for (const vin of right.keys()) if (!left.has(vin)) extra++;

      return {
        yard,
        ordinary: left.size,
        candidate: right.size,
        missing,
        extra,
        changed,
        withinOnePercent: left.size > 0 && 100 * Math.abs(right.size - left.size) <= left.size,
      };
    });
  });
}

type NativeResponse = { method: string; urlSha256: string; bodySha256: string };

function missingSourceResponses(
  required: readonly NativeResponse[],
  journal: typeof ChesterfieldRateJournal.Type,
  runId: string,
) {
  const key = (row: NativeResponse) => [row.method, row.urlSha256, row.bodySha256].join("/");
  const counts = new Map<string, number>();
  const seen = new Set<string>();

  for (const row of journal.attempts) {
    if (
      row.runId !== runId ||
      seen.has(row.id) ||
      row.host !== "chesterfieldauto.com" ||
      row.outcome.kind !== "response" ||
      row.outcome.status !== 200 ||
      !row.outcome.bodySha256
    )
      continue;
    seen.add(row.id);

    const identity = key({
      method: row.method,
      urlSha256: row.urlSha256,
      bodySha256: row.outcome.bodySha256,
    });

    counts.set(identity, (counts.get(identity) ?? 0) + 1);
  }

  let missing = 0;

  for (const response of required) {
    const identity = key(response);
    const available = counts.get(identity) ?? 0;

    if (available === 0) missing++;
    else counts.set(identity, available - 1);
  }

  return missing;
}

export function evaluateChesterfieldDay(root: string, sealSha256: string) {
  return Effect.gen(function* () {
    const pin = yield* Schema.decodeUnknownEffect(digest)(sealSha256);

    const seal = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(close), {
      onExcessProperty: "error",
    })(yield* inputFile(root, "day-close.json", pin, 16384));

    const start = Date.parse(seal.day + "T00:00:00Z"),
      end = start + 86_400_000;

    if (
      !Number.isFinite(start) ||
      new Date(start).toISOString().slice(0, 10) !== seal.day ||
      seal.sourceStartedAt < start ||
      seal.sourceClosedAt < seal.sourceStartedAt ||
      seal.ordinaryAcceptedAt < seal.sourceClosedAt ||
      seal.ordinaryAcceptedAt >= end ||
      seal.legacyRunId === seal.candidateRunId
    )
      return yield* invalid(
        "Daily close must bind two distinct run IDs and one ordered UTC source and publication interval.",
      );

    const decodeJournal = (text: string) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(text).pipe(
        Effect.flatMap(decodeChesterfieldRateJournal),
      );

    const base = yield* decodeJournal(
      yield* inputFile(root, "baseline-journal.json", seal.baselineJournalSha256, 64 * 1024 * 1024),
    );

    const current = yield* decodeJournal(
      yield* inputFile(root, "combined-journal.json", seal.combinedJournalSha256, 64 * 1024 * 1024),
    );

    const rate = yield* judgeChesterfieldRate(base, current);

    const sourceRun = current.writers
      .find((writer) => writer.stack === "vercel")
      ?.runs.find((run) => run.id === seal.legacyRunId);

    const candidateRun = current.writers
      .find((writer) => writer.stack === "cloudflare")
      ?.runs.find((run) => run.id === seal.candidateRunId);

    const sourceIntervalMatches =
      rate.combinedDay === seal.day &&
      sourceRun?.openedAtMs === seal.sourceStartedAt &&
      sourceRun.closedAtMs === seal.sourceClosedAt;

    const consumerAttempts = current.attempts.filter((row) => row.runId === seal.candidateRunId);

    const candidateMatches =
      candidateRun !== undefined &&
      candidateRun.openedAtMs >= seal.sourceClosedAt &&
      candidateRun.closedAtMs !== null &&
      candidateRun.chargedAttempts === 0 &&
      consumerAttempts.length === 0;

    const published = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ordinary), {
      onExcessProperty: "error",
    })(yield* inputFile(root, "ordinary-publication.json", seal.ordinarySha256, 32 * 1024 * 1024));

    if (
      published.legacyRunId !== seal.legacyRunId ||
      published.acceptedAt !== seal.ordinaryAcceptedAt
    )
      return yield* invalid("Ordinary accepted publication does not match the source close.");

    const { census, presence, yards, manifestSha256, nativeResponses } =
      yield* readChesterfieldArchive(root);

    if (manifestSha256 !== seal.manifestSha256)
      return yield* invalid("Native archive does not match the source close.");

    const missingNativeResponses = missingSourceResponses(
      nativeResponses,
      current,
      seal.legacyRunId,
    );

    const dispatchMatches = sourceIntervalMatches && missingNativeResponses === 0;
    const comparison = yield* compareChesterfieldVehicles(published.vehicles, census.vehicles);

    const accountingMatches =
      published.recordsProcessed === census.recordsProcessed &&
      published.recordsRejected === census.recordsRejected &&
      published.duplicateVehicles === census.duplicateVehicles &&
      isDeepStrictEqual(published.observedVins, census.observedVins);

    const exact =
      accountingMatches &&
      comparison.every(
        (y) => y.candidate > 0 && y.extra === 0 && y.missing === 0 && y.changed === 0,
      );

    const report = {
      version: 1,
      source: seal.source,
      day: seal.day,
      sealSha256: pin,
      legacyRunId: seal.legacyRunId,
      candidateRunId: seal.candidateRunId,
      manifestSha256,
      accountingMatches,
      yards: comparison,
      rate,
      sourceRunMatches: dispatchMatches,
      expectedNativeResponses: nativeResponses.length,
      missingNativeResponses,
      archiveConsumerRunMatches: candidateMatches,
      recordedConsumerAttempts: new Set(consumerAttempts.map((row) => row.id)).size,
      liveGateDays: 0,
    };

    if (!dispatchMatches || !candidateMatches || !exact || rate.verdict !== "passed")
      return { status: "held", report } as const;

    return {
      status: "verified",
      report,
      census,
      publication: {
        source: seal.source,
        day: seal.day,
        runId: seal.candidateRunId,
        closureSha256: pin,
        startedAt: seal.sourceStartedAt,
        yards,
        presence,
        ...census,
      },
    } as const;
  });
}
