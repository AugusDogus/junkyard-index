import { writeFile } from "node:fs/promises";
import { z } from "zod/v4";
import { tulsaDeliveryPrefix } from "../src/server/ingestion/bristol-delivery-receipt";
import { captureBristolDeliveries } from "../src/server/ingestion/bristol-delivery-store";
import { ChasencarsCursor } from "../src/server/ingestion/chasencars-cursor";

const [input, output, ...extra] = process.argv.slice(2);
const token = process.env.BLOB_READ_WRITE_TOKEN;
if (!input || !output || extra.length || !token)
  throw Error(
    "Pass the operator's native step roster, a new private output and project Blob access.",
  );
const source = Bun.file(input);
if (source.size > 65536) throw Error("Tulsa step roster exceeds 64 KiB.");
const roster = z
  .strictObject({
    runId: z.uuid(),
    cursor: z.string().max(4096),
    steps: z.array(z.string().min(1).max(256)).min(1).max(6),
  })
  .parse(await source.json());
const terminal = ChasencarsCursor.fromWire(roster.cursor);
if (
  terminal.phase !== "complete" ||
  new Set(roster.steps).size !== roster.steps.length
)
  throw Error(
    "Tulsa lacks its six validated controls or has repeated native steps.",
  );
const steps = [];
for (const stepId of roster.steps) {
  const { deliveries } = await captureBristolDeliveries(
    [{ runId: roster.runId, stepId, attempt: 1 }],
    token,
    undefined,
    tulsaDeliveryPrefix,
  );
  steps.push({ stepId, ...deliveries });
}
await writeFile(
  output,
  JSON.stringify({
    runId: roster.runId,
    requests: terminal.requests,
    bytes: terminal.bytes,
    steps,
  }),
  { flag: "wx", mode: 0o600 },
);
