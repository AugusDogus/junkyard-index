import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import {
  projectPhysicalBatch,
  type ShadowSubmission,
} from "~/lib/search-shadow-batch";
import { compactJson } from "../rewrite-receipts/logs";
import { DIGEST, validatedBuyerHour } from "../rewrite-receipts/receipt";
import { windowStartSchema } from "../rewrite-receipts/window";
import { sha256 } from "../rewrite-receipts/storage";

const hash = z.string().regex(DIGEST);
export const CandidateCommand = z.strictObject({
  version: z.literal(1),
  windowStart: windowStartSchema,
  index: z.int().min(0).max(47),
  buyerSha256: hash,
  slot: z.int().min(0).max(15),
  record: z.int().min(0).max(63),
  ordinal: z.int().min(0).max(63),
  logRow: z.int().min(0).max(2999),
  requestSha256: hash,
  challenge: hash,
});
export type CandidateCommand = z.infer<typeof CandidateCommand>;
type Paired = Extract<ShadowSubmission, { kind: "paired" }>;
type Hidden = NonNullable<Paired["grant"]>["hiddenSources"];
type Page = Paired["pages"][number];
export type NewestReplay = "legacy-primary" | "newest" | "unsupported";

export function effectiveRequest(
  page: Page,
  blocked: Hidden,
  newestReplay: NewestReplay = "newest",
) {
  const { request } = page;
  const firstNewest =
    request.indexName === "vehicles_newest" &&
    newestReplay !== "unsupported" &&
    !request.query?.trim() &&
    page.effectivePage === 0 &&
    page.effectiveHitsPerPage === 24;
  if (
    (request.indexName !== "vehicles" && !firstNewest) ||
    page.effectivePage > 1000 ||
    (blocked.length > 0 && page.effectiveHitsPerPage > 100)
  )
    return null;

  const groups = (request.facetFilters ?? []).map((f) =>
    typeof f === "string" ? [f] : f,
  );
  if (
    request.filters === "yardTypes:self_service" ||
    request.filters === "yardTypes:full_service"
  )
    groups.push([request.filters]);

  const self = groups.every((g) => g.includes("yardTypes:self_service"));
  const full = groups.every((g) => g.includes("yardTypes:full_service"));
  if (groups.length && (self === full || groups.some((g) => !g.length)))
    return null;

  const service = !groups.length
    ? null
    : self
      ? "self_service"
      : "full_service";
  const makes = request.filters?.startsWith('make:"')
    ? [request.filters.slice(6, -1)]
    : [];
  let minimumYear: number | null = null,
    maximumYear: number | null = null;
  for (const filter of request.numericFilters ?? []) {
    const value = Number(filter.slice(6));
    if (filter.startsWith("year>="))
      minimumYear = Math.max(minimumYear ?? value, value);
    else maximumYear = Math.min(maximumYear ?? value, value);
  }
  const query = request.query?.trim().toLowerCase() ?? "";
  // SearchSpec's declaration order is part of the cross-runtime digest.
  const predicate = {
    terms: query ? query.split(/\s+/u) : [],
    ...(firstNewest && newestReplay === "newest"
      ? { sort: "newest" as const }
      : {}),
    makes,
    models: [],
    yardNames: [],
    service,
    earliestArrival: null,
    minimumYear,
    maximumYear,
  };
  const spec = {
    ...predicate,
    page: page.effectivePage,
    hitsPerPage: page.effectiveHitsPerPage,
  };
  const hidden = [...blocked].sort();
  return {
    spec,
    hidden,
    requestSha256: sha256(JSON.stringify([spec, hidden])),
    predicateSha256: sha256(JSON.stringify([predicate, hidden])),
  };
}

export type CandidateRequest = NonNullable<ReturnType<typeof effectiveRequest>>;

export function replayRequest(
  bytes: Uint8Array<ArrayBuffer>,
  c: CandidateCommand,
  now: number,
  newestReplay: NewestReplay,
) {
  if (bytes.byteLength > 3 * 1024 * 1024 || sha256(bytes) !== c.buyerSha256)
    return null;
  const hour = validatedBuyerHour(
    c.index,
    compactJson(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    ),
    now,
    c.windowStart,
  );
  const record = hour?.redis.bucket.records[c.record],
    log = hour?.logs.logs[c.logRow];
  if (
    !record ||
    !log ||
    log.method !== "POST" ||
    record.submission.kind !== "paired"
  )
    return null;
  const timestamp = Date.parse(log.timestamp);
  if (timestamp > record.receivedAt || timestamp < record.receivedAt - 600999)
    return null;

  const submission = record.submission;
  if (!submission.grant) return null;
  const actual = projectPhysicalBatch(
    submission.sentAt,
    submission.grant,
    log.requestBody,
    log.responseBody,
  );
  if (
    actual.kind !== "paired" ||
    actual.batchSize !== submission.batchSize ||
    (log.observedSubqueryCount !== undefined &&
      log.observedSubqueryCount !== submission.batchSize)
  )
    return null;
  const observed = submission.pages.find((p) => p.ordinal === c.ordinal);
  const physicallyAnswered = actual.pages.find((p) => p.ordinal === c.ordinal);
  if (!observed || !physicallyAnswered) return null;
  const backend = { ...observed };
  delete backend.mounted;
  if (!isDeepStrictEqual(backend, physicallyAnswered)) return null;
  if (
    submission.batchSize === 1 &&
    ((log.requestHitCount !== undefined &&
      log.requestHitCount !== String(observed.total)) ||
      (log.requestExhaustiveNbHits !== undefined &&
        observed.countPrecision !== "unknown" &&
        log.requestExhaustiveNbHits !== (observed.countPrecision === "exact")))
  )
    return null;
  const request = effectiveRequest(
    observed,
    submission.grant.hiddenSources,
    newestReplay,
  );
  return request?.requestSha256 === c.requestSha256 ? request : null;
}
