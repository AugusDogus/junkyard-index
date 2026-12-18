import { createHmac } from "node:crypto";
import { expect, test } from "bun:test";
import { verifyNightmailWebhookSignature } from "./nightmail-webhook.ts";

const rawKey = Buffer.alloc(32, 7);
const secret = "whsec_" + rawKey.toString("base64");

function sign(id: string, timestamp: string, body: string): string {
  const digest = createHmac("sha256", rawKey).update(`${id}.${timestamp}.${body}`).digest("base64");

  return `v1,${digest}`;
}

test("verifyNightmailWebhookSignature accepts valid Standard Webhooks v1 signatures including rotated lists", () => {
  const nowMs = 1_797_616_800_000;
  const timestamp = String(Math.floor(nowMs / 1000));
  const id = "mev_0123456789";

  const rawBody = JSON.stringify({
    id,
    type: "message.received",
    data: {
      messageId: "msg_1",
      threadId: "thr_1",
      address: "support@reply.junkyardindex.com",
      subject: "Question about yard coverage",
    },
  });

  const validSig = sign(id, timestamp, rawBody);

  expect(
    verifyNightmailWebhookSignature({
      secret,
      rawBody,
      nowMs,
      headers: {
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": validSig,
      },
    }),
  ).toBe(true);

  expect(
    verifyNightmailWebhookSignature({
      secret,
      rawBody,
      nowMs,
      headers: {
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": `v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= ${validSig}`,
      },
    }),
  ).toBe(true);
});

test("verifyNightmailWebhookSignature rejects stale timestamps, tampered bodies, and invalid secrets", () => {
  const nowMs = 1_797_616_800_000;
  const timestamp = String(Math.floor(nowMs / 1000));
  const staleTimestamp = String(Math.floor(nowMs / 1000) - 301);
  const id = "mev_0123456789";
  const rawBody = '{"id":"mev_0123456789","type":"message.received"}';

  expect(
    verifyNightmailWebhookSignature({
      secret,
      rawBody: rawBody + " ",
      nowMs,
      headers: {
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": sign(id, timestamp, rawBody),
      },
    }),
  ).toBe(false);

  expect(
    verifyNightmailWebhookSignature({
      secret,
      rawBody,
      nowMs,
      headers: {
        "webhook-id": id,
        "webhook-timestamp": staleTimestamp,
        "webhook-signature": sign(id, staleTimestamp, rawBody),
      },
    }),
  ).toBe(false);

  expect(
    verifyNightmailWebhookSignature({
      secret: "not-whsec",
      rawBody,
      nowMs,
      headers: {
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": sign(id, timestamp, rawBody),
      },
    }),
  ).toBe(false);
});
