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
