import { env } from "~/env";
import { collectReceipt } from "~/server/rewrite-receipts/collector";
import { vercelReceiptStorage } from "~/server/rewrite-receipts/vercel-storage";

export const dynamic = "force-dynamic";
export const maxDuration = 45;

function serve(request: Request) {
  return collectReceipt(request, {
    verifier: env.OBSERVATION_RECEIPT_TOKEN_SHA256,
    now: Date.now,
    storage: vercelReceiptStorage,
  });
}

export { serve as GET, serve as PUT };
