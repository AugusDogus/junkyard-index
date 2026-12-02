import { and, eq, isNull, or, sql } from "drizzle-orm";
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
  const newest = db
    .select({ at: sql`max(${SourcePublication.publishedAt})` })
    .from(ingestionSourceRun)
    .innerJoin(ingestionRun, eq(ingestionRun.id, ingestionSourceRun.runId))
    .where(
      and(
        eq(ingestionSourceRun.source, SOURCE),
        sql`${ingestionSourceRun.startedAt} > ${now - SOURCE_FRESHNESS_LOOKBACK_DAYS * DAY_MS}`,
        SourcePublication.acceptedSql,
      ),
    );
  const [yard] = await db
    .select({
      count: yardInventory.vehicleCount,
      publishedAt: yardInventory.lastPublishedAt,
      checkedAt: yardCheck.lastCheckedAt,
      summaryHash: yardSummary.contentHash,
      sourcePublishedAt: sql<number | null>`(${newest})`,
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
  if (
    !yard?.publishedAt ||
    !yard.checkedAt ||
    typeof yard.sourcePublishedAt !== "number"
  )
    return null;
  return {
    count: yard.count,
    yardPublishedAt: yard.publishedAt.getTime(),
    sourcePublishedAt: yard.sourcePublishedAt,
    checkedAt: yard.checkedAt.getTime(),
    summaryHash: yard.summaryHash,
  };
}
