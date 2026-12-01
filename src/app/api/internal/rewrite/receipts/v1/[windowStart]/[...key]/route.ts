import { env } from "~/env";
import { parseSearchWindowStart } from "~/lib/search-observation-period";
import { collectReceipt } from "~/server/rewrite-receipts/collector";
import { vercelReceiptStorage } from "~/server/rewrite-receipts/vercel-storage";
import { windowVerifier } from "~/server/rewrite-receipts/window";

export const dynamic = "force-dynamic";
export const maxDuration = 45;

async function serve(
  request: Request,
  context: { params: Promise<{ windowStart: string }> },
) {
  const start = parseSearchWindowStart((await context.params).windowStart);
  if (start === null) return new Response(null, { status: 404 });
  return collectReceipt(
    request,
    {
      verifier: windowVerifier(start, "receipt", env),
      now: Date.now,
      storage: () => vercelReceiptStorage(start),
    },
    start,
  );
}

export { serve as GET, serve as PUT };
