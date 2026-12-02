import { isDeepStrictEqual } from "node:util";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Option, Schema } from "effect";
import { recordedFirstHit } from "./recorded-first-hit.ts";
import { archivedRequests, locationOptions, type ArchivedRequest } from "./shadow-request-batch.ts";

import {
  ObservedRequest,
  ObservedPage,
  PublicVin,
  PairedSubmission,
} from "./shadow-observation-page.ts";

const optional = Schema.optionalKey;
const natural = Schema.Natural;

export const ArchivedLog = Schema.Struct({
  timestamp: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u),
    Schema.makeFilter((s) => Number.isFinite(Date.parse(s))),
  ),
  signature: Schema.NonEmptyString,
  method: Schema.String,
  pathname: Schema.String,
  status: Schema.String,
  requestBody: Schema.String,
  responseBody: Schema.String,
  requestHitCount: Schema.optional(Schema.String),
  requestExhaustiveNbHits: Schema.optional(Schema.Boolean),
  observedSubqueryCount: Schema.optional(natural),
});

const responseBatch = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ results: Schema.Array(Schema.Json) })),
);

const answer = Schema.decodeUnknownOption(
  Schema.Struct({
    page: natural,
    hitsPerPage: natural,
    nbHits: natural,
    hits: Schema.Array(Schema.Struct({ objectID: PublicVin })),
    exhaustiveNbHits: optional(Schema.Boolean),
    exhaustive: optional(Schema.Struct({ nbHits: optional(Schema.Boolean) })),
  }),
);

const json = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

export function decodedWire(raw: ArchivedRequest) {
  const { params, ...explicit } = raw;
  const fields = new Map(Object.entries(explicit));

  if (params !== undefined && !Schema.is(Schema.String)(params)) return null;

  for (const [key, value] of new URLSearchParams(params)) {
    if (fields.has(key) || ["__proto__", "prototype", "constructor"].includes(key)) return null;

    if (["page", "hitsPerPage", "maxValuesPerFacet"].includes(key) && /^\d{1,6}$/u.test(value))
      fields.set(key, Number(value));
    else if (locationOptions.includes(key) && value === "false") fields.set(key, false);
    else if (value.startsWith("[") || (key === "advancedSyntax" && value === "true")) {
      const parsed = json(value);

      if (Option.isNone(parsed)) return null;
      fields.set(key, parsed.value);
    } else fields.set(key, value);
  }

  // Keep disabled options in the map until all duplicate keys have been checked.
  for (const key of locationOptions) if (fields.get(key) === false) fields.delete(key);

  return Object.fromEntries(fields);
}

function matchesRequest(
  p: typeof ObservedPage.Type,
  raw: ArchivedRequest,
  hidden: readonly IngestionSource[],
) {
  const fields = decodedWire(raw);

  if (!fields) return false;

  const filters = [
    p.request.filters,
    ...IngestionSource.literals
      .filter((s) => hidden.includes(s))
      .map((s) => 'NOT source:"' + s + '"'),
  ]
    .filter(Boolean)
    .join(" AND ");

  const expected = filters ? { ...p.request, filters } : p.request;

  return isDeepStrictEqual(fields, expected);
}

function matchesAnswer(
  p: typeof ObservedPage.Type,
  raw: Schema.Json,
  log: typeof ArchivedLog.Type,
  single: boolean,
) {
  const parsed = answer(raw);

  if (Option.isNone(parsed)) return null;
  const v = parsed.value;

  const flags = [
    v.exhaustive?.nbHits,
    v.exhaustiveNbHits,
    single ? log.requestExhaustiveNbHits : undefined,
  ].filter((v) => v !== undefined);

  if (new Set(flags).size > 1) return null;
  const responseFlag = v.exhaustive?.nbHits ?? v.exhaustiveNbHits;
  const precision = responseFlag === undefined ? "unknown" : responseFlag ? "exact" : "estimated";

  return (
    p.effectiveHitsPerPage === v.hitsPerPage &&
    p.effectivePage === v.page &&
    p.total === v.nbHits &&
    p.countPrecision === precision &&
    (!single || log.requestHitCount === undefined || String(v.nbHits) === log.requestHitCount) &&
    isDeepStrictEqual(
      p.orderedVins,
      v.hits.map((h) => h.objectID),
    )
  );
}

// A clipped candidate remains a possible collision until a trusted field rules it out.
export function compareShadowBatch(b: typeof PairedSubmission.Type, log: typeof ArchivedLog.Type) {
  if (
    !b.grant ||
    !b.pages.length ||
    (log.observedSubqueryCount !== undefined && log.observedSubqueryCount !== b.batchSize)
  )
    return "different";
  const requests = archivedRequests(log.requestBody);

  if (
    Option.isSome(requests) &&
    (requests.value.requests.length !== b.batchSize ||
      !b.pages.every((p) => {
        const raw = requests.value.requests[p.ordinal];

        return raw !== undefined && matchesRequest(p, raw, b.grant?.hiddenSources ?? []);
      }))
  )
    return "different";
  const result = responseBatch(log.responseBody);

  if (Option.isSome(result)) {
    if (result.value.results.length !== b.batchSize) return "different";

    const answers = b.pages.map((p) => {
      const raw = result.value.results[p.ordinal];

      return raw === undefined ? null : matchesAnswer(p, raw, log, b.batchSize === 1);
    });

    if (answers.includes(false)) return "different";

    if (answers.includes(null)) return "partial";

    return Option.isSome(requests) ? "complete" : "partial";
  }

  const first = recordedFirstHit(log.pathname, log.responseBody);
  const p = b.pages.find((p) => p.ordinal === 0);

  if (p && first !== null && p.orderedVins[0] !== first) return "different";

  if (
    b.batchSize === 1 &&
    p &&
    log.requestHitCount !== undefined &&
    log.requestHitCount !== String(p.total)
  )
    return "different";

  if (
    b.batchSize === 1 &&
    p &&
    log.requestExhaustiveNbHits !== undefined &&
    p.countPrecision !== "unknown" &&
    p.countPrecision !== (log.requestExhaustiveNbHits ? "exact" : "estimated")
  )
    return "different";

  return p && first !== null && Option.isSome(requests) ? "retained-first-vin" : "partial";
}

// Apply the browser's public panel to the archived request independently. The
// browser's omitted-page counters cannot establish that a subquery was auxiliary.
const panelRequest = Schema.decodeUnknownOption(ObservedRequest, { onExcessProperty: "error" });

export function archivedPanelOrdinals(log: typeof ArchivedLog.Type) {
  const batch = archivedRequests(log.requestBody);

  if (Option.isNone(batch)) return null;
  const ordinals = [];

  for (const [ordinal, raw] of batch.value.requests.entries()) {
    const fields = decodedWire(raw);

    if (!fields) return null;

    if (fields.type === "facet" || fields.hitsPerPage === 0) continue;
    const { filters, ...other } = fields;

    if (filters === undefined) {
      if (Option.isSome(panelRequest(other))) ordinals.push(ordinal);
      continue;
    }

    if (!Schema.is(Schema.String)(filters)) continue;
    const parts = filters.split(" AND ");

    while (parts.length) {
      const tail = parts.at(-1);
      const name = tail && /^NOT source:"([a-z0-9]+)"$/u.exec(tail)?.[1];

      if (!name || !Schema.is(IngestionSource)(name)) break;
      parts.pop();
    }

    const searchFilters = parts.join(" AND ");

    if (Option.isSome(panelRequest(searchFilters ? { ...other, filters: searchFilters } : other)))
      ordinals.push(ordinal);
  }

  return ordinals;
}
