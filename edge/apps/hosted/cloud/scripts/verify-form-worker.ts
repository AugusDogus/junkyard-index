import assert from "node:assert/strict";

export async function verifyFormWorker(port: string, key: string, cookie: string) {
  const origin = "http://127.0.0.1:" + port;

  const request = (path: string, body?: string, headers?: Record<string, string>) =>
    fetch(origin + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
        cookie,
        ...headers,
      },
      body: body ?? null,
    });

  assert.deepEqual(await (await request("/api/forms/email")).json(), {
    email: "fixture@example.invalid",
  });
  assert.deepEqual(await (await request("/api/forms/email", undefined, { cookie: "" })).json(), {
    email: null,
  });
  assert.deepEqual(
    await (await request("/api/forms/email", undefined, { cookie: cookie + "invalid" })).json(),
    { email: null },
  );

  const data = JSON.stringify({
    name: "Contact Fixture",
    email: "contact@example.invalid",
    message: "Fixture inbox entry.",
  });

  assert.equal((await request("/api/contact", data, { authorization: "" })).status, 401);
  assert.equal(
    (await request("/api/contact", data, { origin: "https://different.invalid" })).status,
    403,
  );
  assert.equal((await request("/api/contact", data, { "content-type": "text/plain" })).status, 415);
  assert.equal((await request("/api/contact")).status, 405);
  assert.equal((await request("/api/contact", "{")).status, 400);

  const tooShort = await request(
    "/api/contact",
    JSON.stringify({ name: "Fixture", email: "contact@example.invalid", message: "short" }),
  );

  assert.equal(tooShort.status, 400);
  assert.deepEqual(await tooShort.json(), { error: "Message must be at least 10 characters" });
  const saved = await request("/api/contact", data);
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await saved.json(), { success: true });

  const invalidYard = await request(
    "/api/request-yard",
    JSON.stringify({ yardName: "Fixture", website: "not-a-yard-url" }),
  );

  assert.equal(invalidYard.status, 400);
  assert.deepEqual(await invalidYard.json(), { error: "Website must be a valid URL" });

  const yard = JSON.stringify({
    yardName: "Fixture Yard",
    website: "site.example",
    userId: "spoof",
  });

  const posts = await Promise.all(
    Array.from({ length: 7 }, (_, n) =>
      request("/api/request-yard", yard, {
        "cf-connecting-ip": "192.0.2.1",
        "x-forwarded-for": "198.51.100." + n,
      }),
    ),
  );

  assert.equal(posts.filter((response) => response.status === 200).length, 3);
  assert.equal(posts.filter((response) => response.status === 429).length, 4);
  assert.equal(
    (await request("/api/request-yard", yard, { cookie: "", "cf-connecting-ip": "192.0.2.2" }))
      .status,
    200,
  );
}
