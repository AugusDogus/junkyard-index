import { createClient } from "@libsql/client/web";
import { z } from "zod";

const runId = z.string().uuid().parse(process.argv[2]);
const url = z.string().min(1).parse(process.env.TURSO_DATABASE_URL);
const authToken = z.string().min(1).parse(process.env.TURSO_AUTH_TOKEN);
const client = createClient({ url, authToken });
try {
  const { rows } = await client.execute({
    sql: `select r.id as runId, s.id as sourceRunId, r.started_at as startedAt,
      s.started_at as sourceStartedAt, r.commit_started_at as commitStartedAt,
      r.inventory_published_at as publishedAt, s.pages_processed as pages,
      s.unique_vehicles as uniqueVehicles
      from ingestion_run r join ingestion_source_run s on s.run_id=r.id
      where r.id=? and r.inventory_published_at is not null
        and r.inventory_outcome in ('published','published_degraded')
        and s.source='wrenchapart' and s.status='success' and s.acceptance_status='accepted'`,
    args: [runId],
  });
  const epoch = z.number().int().nonnegative().safe();
  const [control] = z
    .tuple([
      z.object({
        runId: z.literal(runId),
        sourceRunId: z.literal(`${runId}:wrenchapart`),
        startedAt: epoch,
        sourceStartedAt: epoch,
        commitStartedAt: epoch.nullable(),
        publishedAt: epoch,
        pages: z.number().int().positive(),
        uniqueVehicles: z.number().int().positive(),
      }),
    ])
    .parse(rows);
  console.log(JSON.stringify(control));
} finally {
  client.close();
}
