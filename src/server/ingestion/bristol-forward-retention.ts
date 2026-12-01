import { waitUntil } from "@vercel/functions";
import { verifyBristolDeliveryBackup } from "./bristol-delivery-backup";
import type { BristolStep } from "./bristol-delivery-receipt";
import { captureBristolDeliveries } from "./bristol-delivery-store";
import {
  bristolMirrorConfig,
  bristolMirrorDayTransport,
  readBristolMirror,
  verifyBristolMirror,
  type BristolMirrorConfig,
} from "./bristol-receipt-mirror";

// Keep archive transport off the source request path. Its failure must never cause a yard retry.
export function scheduleBristolMirror(path: string, bytes: Uint8Array) {
  const task = async () => {
    const config = bristolMirrorConfig(
      process.env.BRISTOL_ARCHIVE_ORIGIN,
      process.env.BRISTOL_ARCHIVE_RECOVERY_KEY,
    );
    await verifyBristolMirror(config, "receipt", path, bytes);
  };
  waitUntil(
    task().catch(() => {
      console.error(
        "Bristol receipt archive readback failed. Verify the original and mirror before counting this source step.",
      );
    }),
  );
}

export async function retainBristolDeliveryWindow(
  config: BristolMirrorConfig,
  day: string,
  steps: readonly BristolStep[],
  token: string,
  capture = captureBristolDeliveries,
  send: (url: URL, init: RequestInit) => Promise<Response> = fetch,
) {
  const { deliveries, files, sourceReports } = await capture(steps, token);
  const entries = [...files];
  // Close only reads mirrors. A missed creation cannot be repaired retroactively for gate credit.
  for (let i = 0; i < entries.length; i += 4) {
    await Promise.all(
      entries
        .slice(i, i + 4)
        .map(([name, bytes]) => readBristolMirror(config, name, bytes, send)),
    );
  }
  const archive = await verifyBristolDeliveryBackup(
    day,
    files,
    config.recoveryKey,
    bristolMirrorDayTransport(config, day, send),
  );
  return {
    deliveries: {
      reports: sourceReports,
      failedReportIds: deliveries.failedReportIds,
    },
    archive,
  };
}
