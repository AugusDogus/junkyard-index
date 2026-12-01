import { unstable_cache } from "next/cache";
import { db } from "~/lib/db";
import { retryTursoRead } from "~/lib/turso-read-retry";
import { ProviderLinkStatus } from "~/server/provider-links/provider-link-status";

// The monitor writes once a day; one read of its ~100 rows per 10 minutes
// serves every Better Stack poll. Dates come back from the cache as strings.
const getCachedProviderLinkRows = unstable_cache(
  async () =>
    (await retryTursoRead(() => ProviderLinkStatus.load(db))).map((row) => ({
      ...row,
      since: row.since.getTime(),
      checkedAt: row.checkedAt.getTime(),
    })),
  ["provider-link-check"],
  { revalidate: 600 },
);

// One Better Stack monitor for provider links: 503 when a source's every
// sampled link failed in the latest daily run (dead page, soft 404, generic
// homepage, another site, or a page without the vehicle or yard search), a
// source has been inconclusive (challenge, timeout, no browser) three runs
// in a row, or no run finished in 30 hours; 200 otherwise. The body lists
// every source with each link's evidence.
export async function GET() {
  const rows = (await getCachedProviderLinkRows()).map((row) => ({
    ...row,
    since: new Date(row.since),
    checkedAt: new Date(row.checkedAt),
  }));
  const report = ProviderLinkStatus.evaluate(rows, new Date());
  return Response.json(report, {
    status: ProviderLinkStatus.httpStatus(report),
    headers: { "Cache-Control": "no-store" },
  });
}
