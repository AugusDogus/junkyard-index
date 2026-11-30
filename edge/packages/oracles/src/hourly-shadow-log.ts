import { createHash } from "node:crypto";
import { Option, Schema } from "effect";
import { ArchivedLog, archivedPanelOrdinals, decodedWire } from "./shadow-log-page.ts";
import { PublicVin } from "./shadow-observation-page.ts";
import { recordedFirstHit } from "./recorded-first-hit.ts";

const req = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ requests: Schema.Array(Schema.Record(Schema.String, Schema.Json)) }),
  ),
);

const res = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ results: Schema.Array(Schema.Json) })),
);

const page = Schema.decodeUnknownOption(
  Schema.Struct({
    hits: Schema.Array(Schema.Struct({ objectID: PublicVin })).check(Schema.isMaxLength(1000)),
    nbHits: Schema.Natural,
    page: Schema.Natural,
    hitsPerPage: Schema.Natural,
    exhaustiveNbHits: Schema.optionalKey(Schema.Boolean),
    exhaustive: Schema.optionalKey(Schema.Struct({ nbHits: Schema.optionalKey(Schema.Boolean) })),
  }),
);

const date = Schema.String.check(Schema.makeFilter((t) => Number.isFinite(Date.parse(t))));

export const LogSlice = Schema.Struct({
  from: date,
  to: date,
  capturedAt: date,
  physicalPages: Schema.Natural,
  archivedRows: Schema.Natural,
  lowerBracket: Schema.NullOr(date),
  upperBracket: Schema.NullOr(date),
  pageLimitReached: Schema.Boolean,
  logs: Schema.Array(ArchivedLog),
});

// Persist only reviewed panel fields. Even an auxiliary query string, URL,
// credential, ranking snippet or host must never reach the capture directory.
export function sanitizedLog(log: typeof ArchivedLog.Type): typeof ArchivedLog.Type {
  const multi =
    log.method === "POST" && log.status === "200" && log.pathname === "/1/indexes/*/queries";

  const sig = createHash("sha256").update(log.signature).digest("hex");

  const metadata = {
    timestamp: log.timestamp,
    signature: sig,
    method: multi ? "POST" : "OTHER",
    pathname: multi ? "/1/indexes/*/queries" : "/other",
    status: multi ? "200" : "other",
  };

  if (!multi) return { ...metadata, requestBody: "", responseBody: "" };

  const scope = archivedPanelOrdinals(log),
    requests = req(log.requestBody),
    answers = res(log.responseBody);

  const included = new Set(scope);

  const requestBody =
    scope !== null && Option.isSome(requests)
      ? JSON.stringify({
          requests: requests.value.requests.map((item, n) =>
            included.has(n) ? decodedWire(item) : { indexName: "omitted" },
          ),
        })
      : "";

  const first = recordedFirstHit(log.pathname, log.responseBody);

  const responseBody = Option.isSome(answers)
    ? JSON.stringify({
        results: answers.value.results.map((raw, n) => {
          const value = page(raw);

          return scope !== null && included.has(n) && Option.isSome(value) ? value.value : {};
        }),
      })
    : first !== null && Schema.is(PublicVin)(first)
      ? '{"results":[{"hits":[{"vin":' + JSON.stringify(first) + ","
      : "";

  return {
    ...metadata,
    observedSubqueryCount: log.observedSubqueryCount,
    requestExhaustiveNbHits: log.requestExhaustiveNbHits,
    requestHitCount:
      log.requestHitCount && /^\d{1,10}$/u.test(log.requestHitCount)
        ? log.requestHitCount
        : undefined,
    requestBody,
    responseBody,
  };
}

// Repeated slices observe the same rolling archive. Preserve the maximum
// multiplicity within any one slice so indistinguishable requests stay ambiguous.
export function unionLogSlices(slices: readonly (typeof LogSlice.Type)[]) {
  const rows = new Map<string, { row: typeof ArchivedLog.Type; copies: number }>();

  for (const s of slices) {
    const local = new Map<string, number>();

    for (const row of s.logs) {
      const key = JSON.stringify(row),
        copies = (local.get(key) ?? 0) + 1;

      local.set(key, copies);

      if (copies > (rows.get(key)?.copies ?? 0)) rows.set(key, { row, copies });
    }
  }

  return Array.from(rows.values())
    .flatMap(({ row, copies }) => Array.from({ length: copies }, () => row))
    .sort(
      (a, b) => a.timestamp.localeCompare(b.timestamp) || a.signature.localeCompare(b.signature),
    );
}
