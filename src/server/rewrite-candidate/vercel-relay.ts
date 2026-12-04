import {
  parseSearchWindowStart,
  DEC05_SEARCH_WINDOW,
  type SearchWindowStart,
} from "~/lib/search-observation-period";
import { windowVerifier } from "../rewrite-receipts/window";
import { Redis } from "@upstash/redis";
import { env } from "~/env";
import { vercelReceiptStorage } from "../rewrite-receipts/vercel-storage";
import { slotLedger, type SlotLedger } from "./ledger";
import { serveCandidate } from "./relay";
import { pinnedStage } from "./stage";

const ledgers = new Map<SearchWindowStart, SlotLedger>();
function vercelSlotLedger(start: SearchWindowStart) {
  const ledger = ledgers.get(start);
  if (ledger) return ledger;
  const redis = new Redis({
    url: env.UPSTASH_REDIS_REST_URL,
    token: env.UPSTASH_REDIS_REST_TOKEN,
    retry: { retries: 0 },
    signal: () => AbortSignal.timeout(5000),
  });
  const scoped = slotLedger(
    (script, keys, args) => redis.eval(script, keys, args),
    start,
  );
  ledgers.set(start, scoped);
  return scoped;
}
export async function candidateObservation(
  request: Request,
  context: { params: Promise<{ windowStart: string }> },
) {
  const start = parseSearchWindowStart((await context.params).windowStart);
  if (start === null) return new Response(null, { status: 404 });
  return serveCandidate(
    request,
    {
      verifier: windowVerifier(start, "candidate"),
      now: Date.now,
      storage: () => vercelReceiptStorage(start),
      ledger: () => vercelSlotLedger(start),
      stage: () =>
        pinnedStage(
          env.CANDIDATE_RELAY_API_ORIGIN,
          start === DEC05_SEARCH_WINDOW
            ? env.CANDIDATE_RELAY_DEC05_API_VERSION
            : env.CANDIDATE_RELAY_API_VERSION,
          env.CANDIDATE_RELAY_API_BEARER,
        ),
    },
    start,
  );
}
