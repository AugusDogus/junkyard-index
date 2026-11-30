import { env } from "~/env";
import { probeBristolLogs } from "~/server/bristol-log-access";
import { productionBristolIdentity } from "~/server/bristol-workload-identity";

export const dynamic = "force-dynamic";
export const maxDuration = 20;

export function POST(request: Request) {
  return probeBristolLogs(request, {
    verifier: env.BRISTOL_LOG_PROBE_TOKEN_SHA256,
    production:
      process.env.VERCEL === "1" && process.env.VERCEL_ENV === "production",
    now: Date.now,
    token: productionBristolIdentity,
    send: fetch,
  });
}
