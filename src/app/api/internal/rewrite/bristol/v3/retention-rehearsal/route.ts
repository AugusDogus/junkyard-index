import { get, put } from "@vercel/blob";
import { rehearseBristolRetention } from "~/server/bristol-retention-rehearsal";
import { productionBristolIdentity } from "~/server/bristol-workload-identity";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function POST(request: Request) {
  return rehearseBristolRetention(
    request,
    {
      verifier: process.env.BRISTOL_DEC03_ARCHIVE_PROBE_SHA256,
      production:
        process.env.VERCEL === "1" && process.env.VERCEL_ENV === "production",
      now: Date.now,
      identity: productionBristolIdentity,
      config: () => ({
        blobToken: process.env.BLOB_READ_WRITE_TOKEN,
        origin: process.env.BRISTOL_ARCHIVE_ORIGIN,
        recoveryKey: process.env.BRISTOL_ARCHIVE_RECOVERY_KEY,
      }),
      put,
      get,
      send: fetch,
    },
    "v3",
  );
}
