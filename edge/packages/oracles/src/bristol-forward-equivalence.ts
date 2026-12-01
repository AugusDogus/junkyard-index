import { createHmac, type KeyObject } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Effect, Redacted, Schema } from "effect";
import { readBristolArchive } from "./bristol-archive-manifest.ts";
import { closeBristolDay } from "./bristol-day-close.ts";
import { BristolDayEvidence, dayMs } from "./bristol-day-evidence.ts";
import type { RetainedBristolWindow } from "./bristol-ledger-projection.ts";
import { TrafficProjection } from "./bristol-projection-contract.ts";
import { verifyBristolEnvelope } from "./bristol-projection-signature.ts";
import { summarizeTraffic } from "./crawl-traffic-summary.ts";
import { judgeProjectedBristol } from "./judge-projected-bristol.ts";
import { CaptureFailed } from "./private-capture.ts";

type Input = {
  evidence: typeof BristolDayEvidence.Type;
  deployments: ReadonlySet<string>;
  retained: RetainedBristolWindow;
  rawArchive: string;
  manifest: string;
  bucket: string;
  ledgerWire: string;
  trafficWire: string;
  ledgerKey: KeyObject;
  trafficKey: KeyObject;
  groupKey: Redacted.Redacted<string>;
};

// Run where the archived evidence is authorized. The result contains digests
// and mismatch counts only. Signed aggregate equality is a separate gate from
// an accepted ordinary crawler day.
export const verifyBristolForwardEquivalence = Effect.fnUntraced(function* (input: Input) {
  const day = "2026-12-02";

  if (input.evidence.day !== day || Redacted.value(input.groupKey).length < 32)
    return yield* new CaptureFailed({
      message: "Use the complete forward Bristol reference day and its project comparison key.",
    });
  const source = yield* readBristolArchive(input.rawArchive, input.manifest, input.bucket);

  const raw = yield* closeBristolDay(
    input.evidence,
    source.capture,
    input.deployments,
    input.retained,
  );

  const projected = yield* judgeProjectedBristol(
    day,
    input.ledgerWire,
    input.trafficWire,
    input.ledgerKey,
    input.trafficKey,
  );

  const traffic = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(TrafficProjection))(
    yield* verifyBristolEnvelope(input.trafficWire, "bristol-traffic-v1", day, input.trafficKey),
    { onExcessProperty: "error" },
  );

  const actual = new Map<string, unknown>(Object.entries(projected));
  const expected = new Map<string, unknown>(Object.entries(raw));
  const fields = new Set([...actual.keys(), ...expected.keys()]);

  const differentFields = [...fields].filter(
    (key) => !isDeepStrictEqual(actual.get(key), expected.get(key)),
  ).length;

  const sourceDay = Date.parse(day + "T00:00:00Z") / dayMs;
  const totals = yield* summarizeTraffic(source.capture);

  const tag = (role: string, id: string) =>
    createHmac("sha256", Redacted.value(input.groupKey))
      .update(JSON.stringify(["ordinary-group-v1", day, role, id]))
      .digest("hex");

  const rawGroups = totals.sourceHostYardDays
    .filter((row) => row.utcDay === sourceDay)
    .map(({ source, host, yard, utcDay: _day, ...counts }) => ({
      source: tag("source", source),
      host: tag("host", host),
      yard: yard === null ? null : tag("source-yard", JSON.stringify([source, yard])),
      ...counts,
    }));

  let differentGroups = 0;

  for (let i = 0; i < Math.max(rawGroups.length, traffic.groups.length); i++)
    if (!isDeepStrictEqual(rawGroups[i], traffic.groups[i])) differentGroups++;

  const differentDigests =
    Number(source.manifestSha256 !== traffic.manifestSha256) +
    Number(source.rawSha256 !== traffic.rawSha256);

  return {
    day,
    manifestSha256: source.manifestSha256,
    rawSha256: source.rawSha256,
    comparedGroups: rawGroups.length,
    differentFields,
    differentGroups,
    differentDigests,
    differences: differentFields + differentGroups + differentDigests,
  };
});
