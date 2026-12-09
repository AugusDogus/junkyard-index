import { armySnapshot } from "@junkyard-index/crawlers/army-snapshot";
import { Effect, Schema, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { sha256, type NativeArchive } from "../native-archive/body.ts";
import {
  readSourceCensusPlan,
  previousSourceCensus,
  openSourceCensus,
  stageSourceCensusPart,
  publishSourceCensus,
} from "../publication/source.ts";
import { conflict } from "../publication/source-policy.ts";
import { ArmyAcquisitionDemand, armyAttemptId, readArmyDocument } from "./army-document.ts";
import { prepareCatalogSnapshot } from "./publication.ts";

export const armyInstanceId = (day: string) => "army-" + day + "-" + armyAttemptId(day);

// Walk from the last candidate publication or its verified bootstrap. Each lookup uses
// the original attempt primary key. An empty date never fabricates a publication.
export const nextArmyDay = (now: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const prior = yield* previousSourceCensus("army");
    const dayMs = 86_400_000;

    const [last] = yield* sql<{ day: string }>`SELECT to_char(day,'YYYY-MM-DD') AS day
      FROM inventory.source_census WHERE source='army' AND receipt IS NOT NULL
      ORDER BY day DESC LIMIT 1`;

    // A delayed commit can cross midnight. Resume from its source day even when
    // the next day's acquisition already finished before that commit.
    let start = last
      ? Date.parse(last.day + "T00:00:00Z") + dayMs
      : prior.publishedAt - (prior.publishedAt % dayMs);

    while (start <= now) {
      const days = Array.from(
        { length: Math.min(32, 1 + Math.floor((now - start) / dayMs)) },
        (_, i) => new Date(start + i * dayMs).toISOString().slice(0, 10),
      );

      const found = yield* Schema.decodeUnknownEffect(Schema.Array(ArmyAcquisitionDemand))(
        yield* sql`SELECT to_char(a.admitted_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day, n.run_id::text AS "runId"
        FROM crawl_budget.attempt a JOIN crawl_budget.native_attempt n ON n.attempt_id=a.id
        WHERE a.id IN ${sql.in(days.map(armyAttemptId))} AND n.source='army' AND a.stack='cloudflare'
          AND a.finished_at IS NOT NULL AND a.outcome->>'kind'='response'
          AND a.outcome->>'status'='200' AND a.outcome->'challenge'='false'::jsonb
        ORDER BY a.admitted_at LIMIT 1`,
      );

      if (found[0]) return found[0];
      start += days.length * dayMs;
    }

    return null;
  });

export const prepareArmyDay = <E>(
  demand: ArmyAcquisitionDemand,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) =>
  Effect.gen(function* () {
    const { record, clocks } = yield* readArmyDocument(demand, archive);

    const snapshot = yield* Effect.try({
      try: () => armySnapshot(new TextDecoder("utf-8", { fatal: true }).decode(record.bytes)),
      catch: (cause) =>
        conflict(cause instanceof Error ? cause.message : "Army catalog parsing failed."),
    });

    const evidence = {
      attemptId: record.attemptId,
      originRunId: record.runId,
      bodySha256: record.sha256,
      bytes: record.bytes.length,
      ...clocks,
    };

    const id = {
      source: "army",
      day: demand.day,
      runId: record.attemptId,
      closureSha256: sha256(JSON.stringify(evidence)),
    } as const;

    const existing = yield* readSourceCensusPlan(id);
    const prior = yield* previousSourceCensus("army");

    if (!existing && prior.publishedAt >= clocks.sentAt)
      return yield* conflict(
        "Army dispatch for " +
          demand.day +
          " predates the candidate baseline or commit. Reconcile the two source days before publication.",
      );

    const prepared = yield* prepareCatalogSnapshot(snapshot, {
      ...id,
      startedAt: clocks.sentAt,
      priorAccepted: existing?.priorAccepted ?? prior.accepted,
    });

    return {
      ...prepared,
      id,
      evidence,
      legacy: existing !== null && existing.explicitlyObservedVins === undefined,
    };
  });

export const publishArmyDay = <E>(
  demand: ArmyAcquisitionDemand,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) =>
  Effect.gen(function* () {
    const { manifest, parts, id, evidence, legacy } = yield* prepareArmyDay(demand, archive);
    yield* openSourceCensus(legacy ? Struct.omit(manifest, ["explicitlyObservedVins"]) : manifest);

    for (const part of parts) yield* stageSourceCensusPart(id, part);
    const receipt = yield* publishSourceCensus(id, legacy ? manifest : undefined);

    return { receipt, evidence };
  });
