import { Schema } from "effect";
import { OPS_WEBHOOK_SIGNATURE_HEADER, signOpsWebhookBody } from "../src/telemetry/ops-webhook.ts";

const CiEvent = Schema.Literals([
  "deploy.succeeded",
  "deploy.failed",
  "preview.cleanup_failed",
  "ops.ping",
]);

async function main() {
  const [, , rawEvent, key, rawData] = process.argv;

  if (!rawEvent || !key) {
    throw new Error("Usage: emit-ops-webhook.ts <event> <key> [json-data]");
  }

  const event = Schema.decodeUnknownSync(CiEvent)(rawEvent);
  const url = process.env.JUNKYARD_OPS_WEBHOOK_URL?.trim();
  const secret = process.env.JUNKYARD_OPS_WEBHOOK_SECRET?.trim();

  if (!url || !secret) {
    console.log(`Ops webhook unconfigured; skipping ${event} (${key}).`);

    return;
  }

  const parsedData: unknown = rawData ? JSON.parse(rawData) : undefined;

  const payload = JSON.stringify({
    id: crypto.randomUUID(),
    event,
    key,
    timestamp: new Date().toISOString(),
    ...(parsedData !== undefined ? { data: parsedData } : undefined),
  });

  const signature = signOpsWebhookBody(payload, secret);

  const response = await fetch(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: {
      "content-type": "application/json",
      [OPS_WEBHOOK_SIGNATURE_HEADER]: signature,
    },
    body: payload,
  });

  if (!response.ok) {
    console.warn(`Ops webhook returned HTTP ${response.status} for ${event} (${key}).`);

    return;
  }

  console.log(`Ops webhook delivered ${event} (${key}): HTTP ${response.status}.`);
}

await main().catch((cause: unknown) => {
  console.warn(
    `Ops webhook delivery error: ${cause instanceof Error ? cause.message : String(cause)}`,
  );
});
