import type { KeyObject } from "node:crypto";
import { Effect, Schema } from "effect";
import {
  LedgerProjection,
  ObservationDay,
  TrafficProjection,
} from "./bristol-projection-contract.ts";
import { verifyBristolEnvelope } from "./bristol-projection-signature.ts";
import { CaptureFailed } from "./private-capture.ts";

export function judgeProjectedBristol(
  day: typeof ObservationDay.Type,
  ledgerWire: string,
  trafficWire: string,
  ledgerKey: KeyObject,
  trafficKey: KeyObject,
) {
  return Effect.gen(function* () {
    if (ledgerKey.equals(trafficKey))
      return yield* new CaptureFailed({
        message: "The Vercel ledger and R2 traffic require independent verification keys.",
      });
    const strict = { onExcessProperty: "error" } as const;

    const ledger = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(LedgerProjection))(
      yield* verifyBristolEnvelope(ledgerWire, "bristol-ledger-v1", day, ledgerKey),
      strict,
    );

    const traffic = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(TrafficProjection))(
      yield* verifyBristolEnvelope(trafficWire, "bristol-traffic-v1", day, trafficKey),
      strict,
    );

    if (
      ledger.day !== day ||
      traffic.day !== day ||
      ledger.joinDigest !== traffic.joinDigest ||
      ledger.pagesByRun.length !== traffic.pagesByRun.length ||
      ledger.chunks !== traffic.reportsByChunk.length ||
      ledger.acceptedRuns > ledger.pagesByRun.length
    )
      return yield* new CaptureFailed({
        message: "The signed sources disagree on the day, private join, run count, or chunk count.",
      });

    const {
      host,
      yard,
      timed,
      incomplete,
      unconfirmed,
      minimumGapMs,
      reports,
      missingFailures,
      outsideChunk,
    } = traffic;

    const workflowChunks = ledger.chunks,
      chunksWithReports = traffic.reportsByChunk.filter((n) => n > 0).length;

    const unresolved = new Set<string>([...ledger.issues, ...traffic.issues]);

    if (!traffic.windowClosed || !ledger.logClosed)
      unresolved.add("dispatch-day-or-late-upload-window");

    if (missingFailures) unresolved.add("unreconciled-delivery-failures");

    if (!host || !ledger.pagesByRun.length) unresolved.add("missing-ordinary-traffic");

    if (host !== yard || host !== timed || incomplete || unconfirmed)
      unresolved.add("physical-attempt-attribution");

    if (outsideChunk || chunksWithReports !== workflowChunks)
      unresolved.add("chunk-report-coverage");

    if (ledger.pagesByRun.some((pages, i) => pages !== traffic.pagesByRun[i]))
      unresolved.add("checkpoint-pages-versus-physical-sends");

    if (minimumGapMs === null || minimumGapMs < 0) unresolved.add("completion-to-next-send-pacing");

    if (day === "2026-11-30") unresolved.add("historical-rehearsal");

    if (
      day === "2026-12-02" &&
      (!ledger.nativeDeliveryReports ||
        ledger.nativeDeliveryFailures === undefined ||
        ledger.nativeDeliveryFailures > ledger.nativeDeliveryReports ||
        ledger.nativeDeliveryReports !== traffic.nativeDeliveryReports)
    )
      unresolved.add("native-dispatches-versus-r2");

    return {
      day,
      host,
      yard,
      timed,
      incomplete,
      unconfirmed,
      minimumGapMs,
      reports,
      workflowChunks,
      chunksWithReports,
      acceptedSourceRuns: ledger.acceptedRuns,
      checkpointPages: ledger.pagesByRun.reduce((a, b) => a + b, 0),
      missingFailures,
      nativeDeliveryFailures: ledger.nativeDeliveryFailures,
      archive: ledger.archive,
      outsideChunk,
      unresolved: [...unresolved].sort(),
      limits:
        unresolved.size || minimumGapMs === null
          ? null
          : {
              hostCeiling: host,
              yardCeiling: yard,
              ordinaryReserve: yard,
              separateCrawlerHeadroom: 0,
              completionGapMs: Math.max(2500, minimumGapMs),
            },
    };
  });
}
