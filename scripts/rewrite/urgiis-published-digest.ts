// Read a single scheduled production run and its winning census. Output
// the independently reconstructed digest. --retain retries only the immutable manifest.
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../src/lib/db";
import { ingestionRun, ingestionSourceRun } from "../../schema";
import { env } from "../../src/env";
import {
  retainUrgiisCompletion,
  publishedUrgiisManifest,
} from "../../src/server/ingestion/urgiis-completion";
import { IngestionSnapshotStore } from "../../src/server/ingestion/ingestion-snapshot-store";
import { configuredCrawlBudget } from "../../src/server/ingestion/crawl-permit";
import { digestIis } from "../../src/server/ingestion/urgiis-ordinary";

const [id, retain] = z
  .union([
    z.tuple([z.string().uuid()]),
    z.tuple([z.string().uuid(), z.literal("--retain")]),
  ])
  .parse(process.argv.slice(2));
const [row] = await db
  .select({ run: ingestionRun, source: ingestionSourceRun })
  .from(ingestionRun)
  .innerJoin(ingestionSourceRun, eq(ingestionSourceRun.runId, ingestionRun.id))
  .where(and(eq(ingestionRun.id, id), eq(ingestionSourceRun.source, "urgiis")))
  .limit(1);
if (!row || !env.BLOB_READ_WRITE_TOKEN)
  throw new Error(
    "Supply the scheduled URG run and access to its original private census.",
  );
const store = IngestionSnapshotStore.vercelBlob(env.BLOB_READ_WRITE_TOKEN);
if (retain) {
  const budget = configuredCrawlBudget();
  if (!budget)
    throw new Error(
      "Restoring the accepted manifest requires the project receipt authority.",
    );
  await retainUrgiisCompletion(row.run, row.source, store, budget);
}
const body = await publishedUrgiisManifest(row.run, row.source, store);
if (!body)
  throw new Error("The selected URG source has no accepted publication.");
console.log(digestIis(body));
