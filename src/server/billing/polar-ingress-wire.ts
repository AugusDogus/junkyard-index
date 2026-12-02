import { createHash } from "node:crypto";
import { validateEvent } from "@polar-sh/sdk/webhooks";
import { z } from "zod";
import type { PolarEvent } from "./polar-admission";

const limit = 1024 * 1024;

const occurred = z.object({
  timestamp: z
    .string()
    .datetime({ offset: true })
    .regex(/:\d{2}(?:\.\d{1,6}0*)?(?:Z|[+-]\d{2}:\d{2})$/),
});

type Verified =
  | { kind: "verified"; event: PolarEvent }
  | { kind: "ignored" | "invalid" | "oversized" | "unbound" };

export async function verifyIngress(
  request: Request,
  signer: string,
): Promise<Verified> {
  const deliveryId = request.headers.get("webhook-id");
  const timestamp = request.headers.get("webhook-timestamp");
  const signature = request.headers.get("webhook-signature");
  if (
    !deliveryId ||
    !timestamp ||
    !/^\d+$/.test(timestamp) ||
    !signature ||
    !signer
  )
    return { kind: "invalid" };
  if (Number(request.headers.get("content-length") ?? 0) > limit)
    return { kind: "oversized" };

  const reader = request.body?.getReader();
  if (!reader) return { kind: "invalid" };
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        return { kind: "oversized" };
      }
      chunks.push(part.value);
    }
    const bytes = Buffer.concat(chunks, length);
    const body = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    const verified = validateEvent(
      body,
      {
        "webhook-id": deliveryId,
        "webhook-timestamp": timestamp,
        "webhook-signature": signature,
      },
      signer,
    );
    if (
      verified.type !== "subscription.created" &&
      verified.type !== "customer.state_changed"
    )
      return { kind: "ignored" };

    // The SDK converts event timestamps to Date and drops signed microseconds.
    const parsed: unknown = JSON.parse(body);
    const stamp = occurred.safeParse(parsed);
    if (!stamp.success) return { kind: "invalid" };
    const receipt = {
      deliveryId,
      digest: createHash("sha256").update(bytes).digest("hex"),
      occurredAt: stamp.data.timestamp,
    };
    if (verified.type === "customer.state_changed") {
      const customer = verified.data;
      if (!customer.externalId || !customer.id || !customer.organizationId)
        return { kind: "unbound" };
      return {
        kind: "verified",
        event: {
          ...receipt,
          type: verified.type,
          organizationId: customer.organizationId,
          customerId: customer.id,
          externalId: customer.externalId,
          productIds: customer.activeSubscriptions.map((s) => s.productId),
        },
      };
    }
    const created = verified.data;
    if (
      !created.id ||
      !created.customerId ||
      !created.productId ||
      !created.customer.externalId ||
      !created.customer.organizationId ||
      created.customerId !== created.customer.id ||
      created.productId !== created.product.id ||
      created.customer.organizationId !== created.product.organizationId
    )
      return { kind: "unbound" };
    return {
      kind: "verified",
      event: {
        ...receipt,
        type: verified.type,
        organizationId: created.customer.organizationId,
        customerId: created.customerId,
        externalId: created.customer.externalId,
        subscriptionId: created.id,
        productId: created.productId,
        checkoutId: created.checkoutId,
      },
    };
  } catch {
    return { kind: "invalid" };
  } finally {
    reader.releaseLock();
  }
}
