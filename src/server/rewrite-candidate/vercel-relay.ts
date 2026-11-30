import { Redis } from "@upstash/redis";
import { env } from "~/env";
import { vercelReceiptStorage } from "../rewrite-receipts/vercel-storage";
import { slotLedger, type SlotLedger } from "./ledger";
import { serveCandidate } from "./relay";
import { pinnedStage } from "./stage";

let ledger: SlotLedger | undefined;
function vercelSlotLedger() {
  if (ledger) return ledger;
  const redis = new Redis({
    url: env.UPSTASH_REDIS_REST_URL,
    token: env.UPSTASH_REDIS_REST_TOKEN,
    retry: { retries: 0 },
    signal: () => AbortSignal.timeout(5000),
  });
  ledger = slotLedger((script, keys, args) => redis.eval(script, keys, args));
  return ledger;
}
export function candidateObservation(request: Request) {
  return serveCandidate(request, {
    verifier: env.CANDIDATE_RELAY_TOKEN_SHA256,
    now: Date.now,
    storage: vercelReceiptStorage,
    ledger: vercelSlotLedger,
    stage: () =>
      pinnedStage(
        env.CANDIDATE_RELAY_API_ORIGIN,
        env.CANDIDATE_RELAY_API_VERSION,
        env.CANDIDATE_RELAY_API_BEARER,
      ),
  });
}
