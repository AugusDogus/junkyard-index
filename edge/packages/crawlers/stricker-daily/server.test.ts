import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { HOLLANDER_YARDS } from "../src/hollanderstores/yards.ts";
import { makeHollanderHandler } from "./server.ts";

const url = "http://localhost/v1/strickerauto/card";
const route = "/VehicleDealerShowParts/2364/31";
const html = `<html><a class="hpdcLogo">Stricker Auto Parts</a><p>Showing 1 Vehicles in Inventory</p><div class="individualPartHolder"><span>&#39;17 Ford Focus</span><li>VIN 00000000200000001</li><li>Stock# XYZ</li><a href="${route}">parts</a><img src="https://d1vnbry5hm94g5.cloudfront.net/A/2/3/4/506-T.jpg"></div></html>`;
const content = new TextEncoder().encode(html);

const expected = {
  yard: "strickerauto",
  total: 1,
  rows: [
    {
      displayYear: "'17",
      make: "Ford",
      model: "Focus",
      stock: "XYZ",
      vin: "00000000200000001",
      url: "https://strickerauto.hollanderstores.com" + route,
      imageUrl: "https://d1vnbry5hm94g5.cloudfront.net/A/2/3/4/506-T.jpg",
    },
  ],
};

function headers(bytes = content) {
  return new Headers({
    "content-type": "application/octet-stream",
    "x-roster-bytes": String(bytes.length),
    "x-roster-sha256": createHash("sha256").update(bytes).digest("hex"),
  });
}

test("returns a complete native Stricker page and the hash of the exact returned bytes", async () => {
  const receipt = headers();
  receipt.set("content-length", String(content.length));

  const response = await makeHollanderHandler()(
    new Request(url, { method: "POST", headers: receipt, body: content }),
  );

  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/json");
  const bytes = await response.bytes();
  expect(response.headers.get("x-page-bytes")).toBe(String(bytes.length));
  expect(response.headers.get("x-page-sha256")).toBe(
    createHash("sha256").update(bytes).digest("hex"),
  );
  expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(expected);
});

test("rejects malformed or unsupported envelope and bounded length", async () => {
  const handler = makeHollanderHandler();

  for (const [name, value, status] of [
    ["content-type", "text/html", 400],
    ["content-encoding", "gzip", 400],
    ["content-range", "bytes 0-3/5", 400],
    ["content-length", "1", 400],
    ["x-roster-bytes", "01", 400],
    ["x-roster-bytes", "0", 400],
    ["x-roster-bytes", "52428801", 413],
    ["x-roster-sha256", "X".repeat(64), 400],
  ] as const) {
    const claim = headers();
    claim.set(name, value);

    const response = await handler(
      new Request(url, { method: "POST", headers: claim, body: content }),
    );

    expect(response.status).toBe(status);
    expect(await response.text()).toBe("");
  }
});

test("rejects unverified bytes, invalid UTF-8, a foreign tenant, and incomplete rows", async () => {
  const handler = makeHollanderHandler();

  for (const body of [
    new Uint8Array([0xff]),
    new TextEncoder().encode(html.replace("Stricker Auto Parts", "Other")),
    new TextEncoder().encode(html.replace("Showing 1", "Showing 2")),
    new TextEncoder().encode(html.replace(route, "/VehicleDealerShowParts/1/31")),
    new TextEncoder().encode(html.replace("</html>", "")),
  ]) {
    const response = await handler(
      new Request(url, { method: "POST", headers: headers(body), body }),
    );

    expect(response.status).toBe(422);
    expect(await response.text()).toBe("");
  }

  for (const [key, bad] of [
    ["x-roster-bytes", String(content.length - 1)],
    ["x-roster-bytes", String(content.length + 1)],
    ["x-roster-sha256", "f".repeat(64)],
  ] as const) {
    const claim = headers();
    claim.set(key, bad);

    const response = await handler(
      new Request(url, { method: "POST", headers: claim, body: content }),
    );

    expect(response.status).toBe(422);
    expect(await response.text()).toBe("");
  }
});

test("holds one upload at a time and releases the slot after the sender aborts", async () => {
  const handler = makeHollanderHandler();
  const controller = new AbortController();

  const pending = handler(
    new Request(url, {
      method: "POST",
      signal: controller.signal,
      headers: headers(),
      body: new ReadableStream<Uint8Array>(),
    }),
  );

  const post = () =>
    handler(new Request(url, { method: "POST", headers: headers(), body: content }));

  expect((await post()).status).toBe(503);
  controller.abort();
  expect((await pending).status).toBe(422);
  expect((await post()).status).toBe(200);
});

test("enforces the five compiled tenants and their individual byte ceilings", async () => {
  const handler = makeHollanderHandler();
  const allowed = ["aabcoautoparts", "flap", "nwaupiautoparts", "pascoauto", "strickerauto"];
  const parsed: string[] = [];

  for (const yard of HOLLANDER_YARDS) {
    const endpoint = "http://localhost/v1/" + yard.code + "/card";
    const destination = "/VehicleDealerShowParts/" + yard.tenant + "/31";

    const body = new TextEncoder().encode(
      html.replace("Stricker Auto Parts", yard.logo).replace(route, destination),
    );

    const post = (bytes: Uint8Array<ArrayBuffer>, claim = headers(bytes)) =>
      handler(new Request(endpoint, { method: "POST", headers: claim, body: bytes }));

    const response = await post(body);

    if (!allowed.includes(yard.code)) {
      expect(response.status).toBe(404);
      continue;
    }

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ...expected,
      yard: yard.code,
      rows: [{ ...expected.rows[0], url: new URL(destination, yard.websiteUrl).href }],
    });
    parsed.push(yard.code);

    if (yard.code !== "strickerauto") {
      const large = headers(body);
      large.set("x-roster-bytes", String(40 * 1024 * 1024 + 1));
      expect((await post(body, large)).status).toBe(413);
      expect((await post(content)).status).toBe(422);
      const crossed = new TextEncoder().encode(html.replace("Stricker Auto Parts", yard.logo));
      expect((await post(crossed)).status).toBe(422);
    }
  }

  expect(parsed.sort()).toEqual(allowed);
});

test("exposes only readiness and the compiled internal parse routes", async () => {
  const handler = makeHollanderHandler();
  expect((await handler(new Request("http://localhost/ready"))).status).toBe(200);
  expect((await handler(new Request(url))).status).toBe(405);

  for (const path of ["/", "/v1/different/card", "/v1/strickerauto/card?url=https://example.com"])
    expect((await handler(new Request("http://localhost" + path))).status).toBe(404);
});
