import { createHmac } from "node:crypto";
import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import assert from "node:assert/strict";

export async function verifySubscribeWorker(port: string, key: string, cookie: string) {
  const root = "http://127.0.0.1:" + port;
  const headers = { authorization: "Bearer " + key, cookie };
  const overview = await fetch(root + "/api/dashboard/billing-overview", { headers });
  assert.equal(overview.status, 200);
  assert.equal(await overview.json(), "none");

  const path = "/subscribe?tier=lite&interval=annual";

  const guest = await fetch(root + path, {
    headers: { authorization: "Bearer " + key },
    redirect: "manual",
  });

  assert.equal(guest.status, 307);
  assert.equal(guest.headers.get("location"), "/auth/sign-in?returnTo=" + encodeURIComponent(path));

  const subscribed = await fetch(root + path, { headers, redirect: "manual" });
  assert.equal(subscribed.status, 200);
  assert.equal(subscribed.headers.get("cache-control"), "private, no-store");
  const body = await subscribed.text();
  assert.ok(body.includes("Lite Plan") || body.includes("Lite<!-- --> Plan"));
  assert.ok(body.includes("Continue to Polar checkout"));
  assert.ok(body.includes("Terms of Service") && body.includes("Privacy Policy"));
  assert.ok(/type="checkbox"[^>]+required/u.test(body));
  assert.ok(/<button[^>]*disabled[^>]*>Continue to Polar checkout/u.test(body));

  const denied = await fetch(root + path, {
    headers: { ...headers, host: "junkyardindex.com" },
    redirect: "manual",
  });

  assert.equal(denied.status, 503);
}

export async function verifyStripeWorker(port: string, cookie: string) {
  const root = "http://127.0.0.1:" + port;
  const origin = "https://junkyardindex.com";
  const headers = { cookie, origin, "content-type": "application/json" };

  const overview = async () => {
    const response = await fetch(root + "/api/dashboard/billing-overview", { headers });
    assert.equal(response.status, 200);

    return response.json();
  };

  assert.equal(await overview(), "stripe-checkout");
  const checkout = root + "/api/dashboard/billing-checkout";

  const body = JSON.stringify({
    tier: "full",
    interval: "monthly",
    provider: "stripe",
    termsVersion: AuthPage.termsVersion,
  });

  const post = { method: "POST", headers, body };
  assert.equal(
    (await fetch(checkout, { ...post, headers: { ...headers, origin: "https://example.invalid" } }))
      .status,
    403,
  );
  assert.equal(
    (await fetch(checkout, { ...post, body: body.replace("stripe", "polar") })).status,
    503,
  );
  const session = await fetch(checkout, post);
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { url: "https://checkout.stripe.com/fixture" });

  const returned = await fetch(root + "/api/dashboard/billing-return", {
    headers,
    redirect: "manual",
  });

  assert.equal(returned.status, 303);
  assert.equal(returned.headers.get("location"), "/settings/searches?checkout=success");
  assert.equal(await overview(), "active-full");
  const portal = await fetch(root + "/settings/billing", { headers, redirect: "manual" });
  assert.equal(portal.headers.get("location"), "https://billing.stripe.com/fixture");

  const event = JSON.stringify({
    type: "customer.subscription.deleted",
    livemode: true,
    data: { object: { customer: "cus_fixture" } },
  });

  const timestamp = Math.floor(Date.now() / 1000);

  const signature = createHmac("sha256", "whsec_fixture")
    .update(timestamp + "." + event)
    .digest("hex");

  const deliver = (payload: string) =>
    fetch(root + "/api/webhooks/stripe", {
      method: "POST",
      body: payload,
      headers: { "stripe-signature": "t=" + timestamp + ",v1=" + signature },
    });

  assert.equal((await deliver(event + " ")).status, 400);
  assert.equal((await deliver(event)).status, 204);
  assert.equal((await deliver(event)).status, 204);
  assert.equal(await overview(), "active-full");
}
