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
  assert.equal(
    guest.headers.get("location"),
    "/auth/sign-in?returnTo=" +
      encodeURIComponent("/subscribe?tier=full&interval=annual&from=lite"),
  );

  const subscribed = await fetch(root + path, { headers, redirect: "manual" });
  assert.equal(subscribed.status, 200);
  assert.equal(subscribed.headers.get("cache-control"), "private, no-store");
  const body = await subscribed.text();
  assert.ok(body.includes("Full Plan") || body.includes("Full<!-- --> Plan"));
  assert.ok(body.includes("The Lite plan is no longer available for new sign-ups."));
  assert.ok(body.includes("Continue to Polar checkout"));
  assert.ok(body.includes("Terms of Service") && body.includes("Privacy Policy"));
  assert.ok(/<input[^>]+required[^>]+type="checkbox"|type="checkbox"[^>]+required/u.test(body));
  assert.ok(/<button[^>]*>.*?Continue to Polar checkout.*?<\/button>/u.test(body));

  const denied = await fetch(root + path, {
    headers: { ...headers, host: "junkyardindex.com" },
    redirect: "manual",
  });

  assert.equal(denied.status, 503);
}

const stripePlan = JSON.stringify({
  tier: "full",
  interval: "monthly",
  provider: "stripe",
  termsVersion: AuthPage.termsVersion,
});

async function verifyBillingSettings(
  root: string,
  headers: Record<string, string>,
  tier: "active-lite" | "active-full",
  url: string,
) {
  const page = await fetch(root + "/settings/billing", { headers, redirect: "manual" });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Open billing portal/u);
  const settings = await fetch(root + "/api/dashboard/settings", { headers });
  assert.equal(settings.status, 200);
  assert.partialDeepStrictEqual(await settings.json(), { billing: tier });

  const path = root + "/api/dashboard/billing-portal";
  assert.equal((await fetch(path, { headers })).status, 405);
  assert.equal(
    (
      await fetch(path, {
        method: "POST",
        headers: { ...headers, origin: "https://example.invalid" },
      })
    ).status,
    403,
  );
  const portal = await fetch(path, { method: "POST", headers, redirect: "manual" });
  assert.equal(portal.status, 200);
  assert.deepEqual(await portal.json(), { url });
}

export async function verifyPolarSubscriber(port: string, cookie: string) {
  const root = "http://127.0.0.1:" + port;

  const headers = {
    cookie,
    origin: "https://junkyardindex.com",
    "content-type": "application/json",
  };

  const overview = await fetch(root + "/api/dashboard/viewer?kind=pricing", { headers });
  assert.deepEqual(await overview.json(), { kind: "account", billing: "active-lite" });
  await verifyBillingSettings(root, headers, "active-lite", "https://polar.sh/fixture");

  const checkout = await fetch(root + "/api/dashboard/billing-checkout", {
    method: "POST",
    headers,
    body: stripePlan,
  });

  assert.equal(checkout.status, 503);
}

export async function verifyStripeWorker(port: string, cookie: string) {
  const root = "http://127.0.0.1:" + port;
  const origin = "https://junkyardindex.com";
  const headers = { cookie, origin, "content-type": "application/json" };

  const overview = async () => {
    const response = await fetch(root + "/api/dashboard/billing-overview", { headers });
    assert.equal(response.status, 200);
    const billing: unknown = await response.json();
    const pricing = await fetch(root + "/api/dashboard/viewer?kind=pricing", { headers });
    assert.equal(pricing.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await pricing.json(), { kind: "account", billing });

    return billing;
  };

  const guest = await fetch(root + "/api/dashboard/viewer?kind=pricing");
  assert.deepEqual(await guest.json(), { kind: "guest" });
  const viewer = await fetch(root + "/api/dashboard/viewer", { headers });
  assert.deepEqual(await viewer.json(), { kind: "account" });
  assert.equal(await overview(), "stripe-checkout");

  const review = async () => {
    const response = await fetch(root + "/subscribe?tier=full&interval=monthly", {
      headers,
      redirect: "manual",
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");

    return response.text();
  };

  const before = await review();
  assert.ok(before.includes("Start 7\u2011day free trial"));
  assert.ok(!before.includes("Continue to Polar checkout"));
  assert.match(before, /<input[^>]+required[^>]+type="checkbox"|type="checkbox"[^>]+required/u);
  const checkout = root + "/api/dashboard/billing-checkout";

  const post = { method: "POST", headers, body: stripePlan };
  assert.equal(
    (await fetch(checkout, { ...post, headers: { ...headers, origin: "https://example.invalid" } }))
      .status,
    403,
  );
  assert.equal(
    (await fetch(checkout, { ...post, body: stripePlan.replace("stripe", "polar") })).status,
    503,
  );
  const session = await fetch(checkout, post);
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { url: "https://checkout.stripe.com/fixture" });

  const deleteAccount = () =>
    fetch(root + "/api/dashboard/settings", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "delete_account" }),
    });

  assert.equal((await deleteAccount()).status, 409);

  const returned = await fetch(root + "/api/dashboard/billing-return", {
    headers,
    redirect: "manual",
  });

  assert.equal(returned.status, 303);
  assert.equal(returned.headers.get("location"), "/settings/searches?checkout=success");
  assert.equal(await overview(), "active-full");
  const after = await review();
  assert.ok(after.includes("Manage Subscription"));
  assert.ok(!after.includes("Start 7\u2011day free trial"));
  assert.equal((await fetch(checkout, post)).status, 503);
  await verifyBillingSettings(root, headers, "active-full", "https://billing.stripe.com/fixture");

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

  // The fixture fails the first cancellation. The account must survive for a retry.
  assert.equal((await deleteAccount()).status, 503);
  assert.equal(await overview(), "active-full");
  const deleted = await deleteAccount();
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true });
  assert.equal((await deleteAccount()).status, 401);
  assert.equal((await deliver(event)).status, 204);
}
