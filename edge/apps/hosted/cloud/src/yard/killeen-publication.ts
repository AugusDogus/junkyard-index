import { YardListing, type YardListingRow } from "@junkyard-index/inventory/yard-listing";
import type { YardPage } from "@junkyard-index/inventory/yard-page";
import { SqlClient } from "effect/sql";
import {
  AcceptedKilleenPublication,
  documentSha256,
  KilleenDocumentProof,
} from "../infrastructure/killeen-document.ts";

type Page = NonNullable<ReturnType<typeof YardPage.document>>;

type Published = typeof AcceptedKilleenPublication.Type;

type Row = typeof YardListingRow.Type;

export const acceptedKilleenPublication = (sql: SqlClient.SqlClient) => sql`(
  SELECT jsonb_build_object(
    'source',r.source,'yard',p.yard,'day',r.day,'runId',r.run_id,'closureSha256',r.closure_sha256,
    'sourceStartedAt',p.started_at,'committedAt',p.committed_at,
    'sourcePublishedAt',r.plan #> '{ordinaryClock,publishedAt}',
    'checkedAt',r.plan #> '{ordinaryClock,commitStartedAt}',
    'directoryCommittedAt',d.committed_at,'accepted',r.receipt->'accepted',
    'observed',r.receipt->'observed','yardCount',p.accepted,'yardObserved',p.observed)
  FROM (
    SELECT source,day,run_id,closure_sha256,receipt,plan FROM inventory.source_census
    WHERE source='vinplus' AND receipt IS NOT NULL
    ORDER BY day DESC, coalesce(plan#>>'{ordinaryClock,publishedAt}',receipt->>'committedAt')::bigint DESC, run_id DESC
    LIMIT 1
  ) r
  JOIN inventory.source_census_published_yard y USING(source,day,run_id)
  JOIN inventory.crawl_publication p ON (p.source,p.yard,p.day)=(y.source,y.code,y.day)
  JOIN inventory.native_yard_directory d ON d.singleton AND d.committed_at>=p.committed_at
  WHERE c.source='vinplus' AND c.code='killeen' AND (y.source,y.code)=(c.source,c.code)
    AND NOT EXISTS(SELECT FROM inventory.crawl_publication newer
      WHERE newer.source=p.source AND (newer.day>p.day OR newer.committed_at>p.committed_at))
    AND y.disposition='accepted' AND (y.accepted,y.observed)=(p.accepted,p.observed)
    AND p.digest=r.closure_sha256 AND p.committed_at::text=r.receipt->>'committedAt'
    AND p.started_at::text=r.plan->>'startedAt'
    AND r.receipt @> jsonb_build_object('source',r.source,'day',r.day,'runId',r.run_id,'closureSha256',r.closure_sha256)
    AND r.plan @> jsonb_build_object('source',r.source,'day',r.day,'runId',r.run_id,'closureSha256',r.closure_sha256)
)`;

// Keep the legacy yardSummary.contentHash contract. Property order is part of
// the existing fingerprint. The receipt and wire body use SHA-256 separately.
function legacyVehicle(row: Row) {
  const v = YardListing.vehicle(row);

  return {
    vin: v.vin,
    year: v.year,
    make: v.make,
    model: v.model,
    sourceModel: v.sourceModel,
    trim: v.trim,
    engine: v.engine,
    color: v.color,
    stockNumber: v.stockNumber,
    section: v.section,
    row: v.row,
    space: v.space,
    imageUrl: v.imageUrl,
    detailsUrl: v.detailsUrl,
    addedAt: v.addedAt,
    addedBy: v.addedBy,
  };
}

function legacyHash(value: string) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;

  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }

  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);

  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const week = 7 * 86400000;

const staleAfter = 36 * 3600000;

export function killeenPublicationProof(
  model: Page,
  rows: readonly Row[],
  publication: Published,
  now: number,
): typeof KilleenDocumentProof.Type | null {
  const { yard, context } = model;

  const { sourceStartedAt, checkedAt, sourcePublishedAt, committedAt, directoryCommittedAt } =
    publication;

  if (
    yard.dormant ||
    model.stale ||
    model.noIndexFollow ||
    context.checkUnknown ||
    context.checkedAt !== checkedAt ||
    yard.check?.at !== checkedAt ||
    yard.publishedAt !== checkedAt ||
    yard.count !== publication.yardCount ||
    rows.length !== publication.yardCount ||
    publication.accepted < publication.yardCount ||
    publication.observed < publication.accepted ||
    publication.yardObserved < publication.yardCount ||
    publication.observed < publication.yardObserved ||
    sourceStartedAt > checkedAt ||
    new Date(sourceStartedAt).toISOString().slice(0, 10) !== publication.day ||
    checkedAt > sourcePublishedAt ||
    sourcePublishedAt > committedAt ||
    committedAt > directoryCommittedAt ||
    directoryCommittedAt > now
  )
    return null;

  const vehicles = rows
    .map(legacyVehicle)
    .sort((a, b) => b.addedAt - a.addedAt || (a.vin < b.vin ? -1 : a.vin > b.vin ? 1 : 0));

  const lastArrivalAt = yard.check.lastArrivalAt;

  let validUntil = checkedAt + staleAfter + 1;

  if (lastArrivalAt !== null && lastArrivalAt + week >= now)
    validUntil = Math.min(validUntil, lastArrivalAt + week + 1);

  for (const v of vehicles) {
    if (v.addedBy === "first-seen") continue;

    if (v.addedAt > now) validUntil = Math.min(validUntil, v.addedAt);
    else if (v.addedAt + week >= now) validUntil = Math.min(validUntil, v.addedAt + week + 1);
  }

  if (validUntil <= now) return null;

  return {
    ...publication,
    version: 1,
    yardPublishedAt: yard.publishedAt,
    summaryHash: rows.length + ":" + legacyHash(JSON.stringify(vehicles)),
    nearbySha256: documentSha256(
      JSON.stringify(
        context.nearby.map(({ href, name, city, state, count, miles }) => [
          href,
          name,
          city,
          state,
          count,
          Math.round(miles),
        ]),
      ),
    ),
    lastArrivalAt,
    weeklyArrivals: model.headerCount,
    renderedAt: now,
    validUntil,
  };
}
