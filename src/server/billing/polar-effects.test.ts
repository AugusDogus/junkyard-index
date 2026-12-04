import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { deliverPolarEffect, type PolarDispatch } from "./polar-effects";

const claim: PolarDispatch = {
  kind: "subscription_state_changed",
  token: "10000000-0000-4000-8000-000000000001",
  businessKey: "business",
  externalId: "owner",
  tier: "lite",
  activeSubscriptionCount: 2,
};
const config = {
  posthogHost: "https://analytics.example.invalid",
  posthogKey: "test-key",
};
test("preserves analytics properties and retains the sanitized acknowledgement preimage", async () => {
  const sent: string[] = [];
  const result = await deliverPolarEffect(
    claim,
    config,
    async (url, options) => {
      expect(options.method).toBe("POST");
      expect(options.redirect).toBe("manual");
      expect(JSON.parse(String(options.body))).toMatchObject({
        api_key: "test-key",
        batch: [
          {
            event: "subscription_state_changed",
            distinct_id: "owner",
            uuid: claim.token,
            properties: {
              plan_tier: "lite",
              has_active_subscription: true,
              active_subscription_count: 2,
              $geoip_disable: true,
            },
          },
        ],
      });
      sent.push(url.toString());
      return Response.json(
        { status: "Ok" },
        { headers: { "x-request-id": "request-1" } },
      );
    },
  );
  expect(sent).toEqual(["https://analytics.example.invalid/batch/"]);
  expect(result.status).toBe("confirmed");
  expect(result.evidenceJson).toContain("request-1");
  expect(result.evidenceJson).not.toContain("test-key");
  expect(result.evidenceSha256).toBe(
    createHash("sha256").update(result.evidenceJson).digest("hex"),
  );
});

test("HTML, oversized replies, unavailable transport and redirects stay uncertain without retry", async () => {
  for (const answer of [
    new Response("<html>"),
    Response.json({ status: 0 }),
    Response.json({ status: "Ok", quota_limited: ["events"] }),
    Response.json({ status: 1, padding: " ".repeat(16384) }),
    Response.redirect("https://example.invalid"),
    null,
  ]) {
    let count = 0;
    const result = await deliverPolarEffect(claim, config, async () => {
      count++;
      if (!answer) throw Error("no reply");
      return answer;
    });
    expect(count).toBe(1);
    expect(result.status).toBe("uncertain");
  }
});

test("preserves the Google conversion URL, accepts HTTP 204 and records disabled configuration", async () => {
  const conversion = { ...claim, kind: "conversion" } as const;
  let count = 0;
  const sent = await deliverPolarEffect(
    conversion,
    { ...config, conversionId: "123", conversionLabel: "registered" },
    async (url, options) => {
      count++;
      expect(options.method).toBe("GET");
      expect(url.toString()).toBe(
        "https://www.googleadservices.com/pagead/conversion/123/?label=registered&value=1.0&currency=USD",
      );
      return new Response(null, { status: 204 });
    },
  );
  expect(sent.status).toBe("confirmed");
  const forbidden = async () => {
    count++;
    throw Error("unexpected dispatch");
  };
  expect((await deliverPolarEffect(conversion, config, forbidden)).status).toBe(
    "disabled",
  );
  expect(
    (
      await deliverPolarEffect(
        conversion,
        { ...config, conversionId: "123" },
        forbidden,
      )
    ).status,
  ).toBe("uncertain");
  expect(count).toBe(1);
});
