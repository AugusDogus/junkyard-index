import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import {
  ingestionRun,
  ingestionSourceRun,
  sourceControl,
  yardCheck,
  yardInventory,
  yardSummary,
} from "~/schema";
import { SOURCE_FRESHNESS_LOOKBACK_DAYS } from "./ingestion/durable-health";
import { SourcePublication } from "./ingestion/source-publication";

const SOURCE = "vinplus";
const YARD = "killeen";
const DAY_MS = 24 * 60 * 60 * 1000;

// Read yard, owner visibility, and the newest accepted source publication in one statement.
export async function readKilleenPublication(db: LibSQLDatabase, now: number) {
  const newest = db.$with("latest_killeen_source_publication").as(
    db
      .select({
        runId: ingestionRun.id,
        sourcePublishedAt: SourcePublication.publishedAt,
        sourceStartedAt: ingestionSourceRun.startedAt,
        sourceStatus: ingestionSourceRun.status,
        inventoryOutcome: ingestionRun.inventoryOutcome,
        sourceCount: ingestionSourceRun.uniqueVehicles,
        commitStartedAt: ingestionRun.commitStartedAt,
      })
      .from(ingestionSourceRun)
      .innerJoin(ingestionRun, eq(ingestionRun.id, ingestionSourceRun.runId))
      .where(
        and(
          eq(ingestionSourceRun.source, SOURCE),
          sql`${ingestionSourceRun.startedAt} > ${now - SOURCE_FRESHNESS_LOOKBACK_DAYS * DAY_MS}`,
          SourcePublication.acceptedSql,
        ),
      )
      .orderBy(desc(SourcePublication.publishedAt), desc(ingestionRun.id))
      .limit(1),
  );
  const [yard] = await db
    .with(newest)
    .select({
      count: yardInventory.vehicleCount,
      publishedAt: yardInventory.lastPublishedAt,
      checkedAt: yardCheck.lastCheckedAt,
      lastArrivalAt: yardCheck.lastArrivalAt,
      summaryHash: yardSummary.contentHash,
      runId: newest.runId,
      sourcePublishedAt: newest.sourcePublishedAt,
      sourceStartedAt: newest.sourceStartedAt,
      sourceStatus: newest.sourceStatus,
      inventoryOutcome: newest.inventoryOutcome,
      sourceCount: newest.sourceCount,
      commitStartedAt: newest.commitStartedAt,
    })
    .from(yardInventory)
    .innerJoin(
      yardCheck,
      and(
        eq(yardInventory.source, yardCheck.source),
        eq(yardInventory.locationCode, yardCheck.locationCode),
      ),
    )
    .innerJoin(
      yardSummary,
      and(
        eq(yardInventory.source, yardSummary.source),
        eq(yardInventory.locationCode, yardSummary.locationCode),
        eq(yardInventory.updatedAt, yardSummary.builtFor),
      ),
    )
    .leftJoin(sourceControl, eq(yardInventory.source, sourceControl.source))
    .innerJoin(newest, sql`true`)
    .where(
      and(
        eq(yardInventory.source, SOURCE),
        eq(yardInventory.locationCode, YARD),
        eq(yardCheck.outcome, "fetched"),
        or(
          isNull(sourceControl.visibility),
          eq(sourceControl.visibility, "shown"),
        ),
      ),
    );
  if (!yard?.publishedAt || !yard.checkedAt || !yard.sourcePublishedAt)
    return null;
  return {
    count: yard.count,
    yardPublishedAt: yard.publishedAt.getTime(),
    sourcePublishedAt: yard.sourcePublishedAt.getTime(),
    checkedAt: yard.checkedAt.getTime(),
    summaryHash: yard.summaryHash,
    lastArrivalAt: yard.lastArrivalAt?.getTime() ?? null,
    ordinaryRun: {
      runId: yard.runId,
      startedAt: yard.sourceStartedAt.getTime(),
      commitStartedAt: yard.commitStartedAt?.getTime() ?? null,
      sourceStatus: yard.sourceStatus,
      inventoryOutcome: yard.inventoryOutcome,
      count: yard.sourceCount,
    },
  };
}
