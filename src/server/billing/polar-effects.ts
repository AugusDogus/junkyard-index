import { createHash } from "node:crypto";
import type { PlanTier } from "~/lib/plans";
import type { PolarExternalEffect } from "./polar-admission-outbox";
import { z } from "zod";

type Send = (url: URL, init: RequestInit) => Promise<Response>;

export interface PolarDispatch {
  kind: PolarExternalEffect;
  token: string;
  businessKey: string;
  externalId: string;
  tier: PlanTier;
  activeSubscriptionCount: number;
}

export interface PolarDestinations {
  posthogHost: string;
  posthogKey: string;
  conversionId?: string | undefined;
  conversionLabel?: string | undefined;
}

type DispatchResult = {
  status: "confirmed" | "disabled" | "uncertain";
  evidenceSha256: string;
  evidenceJson: string;
};

const posthogAccepted = z.object({
  status: z.union([z.literal("Ok"), z.literal(1)]),
  quota_limited: z.array(z.string()).length(0).optional(),
});

const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

export async function deliverPolarEffect(
  claim: PolarDispatch,
  config: PolarDestinations,
  send: Send = fetch,
): Promise<DispatchResult> {
  const trace = [claim.kind, sha256(claim.businessKey), claim.token];
  const receipt = (
    status: DispatchResult["status"],
    facts: readonly (string | number | null)[],
  ): DispatchResult => {
    const evidenceJson = JSON.stringify([
      "polar-effect/v1",
      trace,
      status,
      facts,
    ]);
    return { status, evidenceJson, evidenceSha256: sha256(evidenceJson) };
  };
  try {
    let response: Response;
    const options = {
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    } as const;

    if (claim.kind === "conversion") {
      if (!config.conversionId && !config.conversionLabel)
        return receipt("disabled", ["conversion configuration absent"]);
      if (!config.conversionId || !config.conversionLabel)
        return receipt("uncertain", ["incomplete conversion configuration"]);

      const url = new URL("https://www.googleadservices.com");
      url.pathname =
        "/pagead/conversion/" + encodeURIComponent(config.conversionId) + "/";
      url.searchParams.set("label", config.conversionLabel);
      url.searchParams.set("value", "1.0");
      url.searchParams.set("currency", "USD");
      response = await send(url, { ...options, method: "GET" });
    } else {
      // posthog-node queues capture() and swallows errors from captureImmediate().
      // This receiver needs an acknowledged single request before completing a claim.
      const properties =
        claim.kind === "subscription_created"
          ? { plan_tier: claim.tier }
          : {
              has_active_subscription: claim.tier !== "free",
              plan_tier: claim.tier,
              active_subscription_count: claim.activeSubscriptionCount,
            };
      const url = new URL(config.posthogHost.replace(/\/$/, "") + "/batch/");
      const now = new Date().toISOString();
      response = await send(url, {
        ...options,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          api_key: config.posthogKey,
          sent_at: now,
          batch: [
            {
              distinct_id: claim.externalId,
              event: claim.kind,
              uuid: claim.token,
              timestamp: now,
              properties: { ...properties, $geoip_disable: true },
            },
          ],
        }),
      });
    }

    const providerId =
      response.headers.get("x-request-id") ??
      response.headers.get("x-goog-request-id");
    const body = await acknowledgement(response);
    const contentType = response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase();
    const knownMime =
      contentType === "application/json" || contentType === "image/gif"
        ? contentType
        : null;
    const facts = [
      response.status,
      providerId && /^[A-Za-z0-9._:-]{1,128}$/.test(providerId)
        ? providerId
        : null,
      knownMime,
      body ? sha256(body) : null,
    ];
    let accepted = false;
    if (claim.kind === "conversion") {
      accepted =
        response.status === 204 ||
        (response.status === 200 &&
          knownMime === "image/gif" &&
          !!body &&
          /^(GIF87a|GIF89a)$/.test(body.toString("ascii", 0, 6)) &&
          body.length >= 14 &&
          body[body.length - 1] === 0x3b);
    } else if (
      response.status === 200 &&
      body &&
      knownMime === "application/json"
    ) {
      try {
        const json: unknown = JSON.parse(body.toString("utf8"));
        accepted = posthogAccepted.safeParse(json).success;
      } catch {
        accepted = false;
      }
    }
    return receipt(accepted ? "confirmed" : "uncertain", facts);
  } catch {
    return receipt("uncertain", ["provider acknowledgement unavailable"]);
  }
}

async function acknowledgement(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return Buffer.concat(chunks, length);
      length += part.value.byteLength;
      if (length > 16_384) {
        await reader.cancel();
        return null;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
}
