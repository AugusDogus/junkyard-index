import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { serveGuestPricing } from "./guest-pricing";
import release from "./guest-pricing-release.json";

const token = "a".repeat(64);
const origin = "https://junkyardindex.com";

test("only eligible pricing documents reach the Worker", async () => {
  const deny = () => {
    throw new Error("No network read was expected.");
  };
  for (const request of [
    new Request(origin + "/pricing?plan=lite"),
    new Request(origin + "/pricing", { method: "POST" }),
    new Request(origin + "/pricing", {
      headers: { authorization: "Bearer somebody" },
    }),
    new Request(origin + "/pricing", {
      headers: { cookie: "__Secure-better-auth.session_token=fixture" },
    }),
    new Request(origin + "/pricing", {
      headers: { accept: "text/x-component" },
    }),
    new Request(origin + "/_astro/unknown.ABCDEF01.js"),
    new Request(origin + Object.keys(release.assets)[0]),
    new Request(origin + "/subscribe"),
  ]) {
    let reads = 0;
    expect(
      await serveGuestPricing(request, token, () => {
        reads++;
        return deny();
      }),
    ).toBeNull();
    expect(reads).toBe(0);
  }
});

test("only a same-origin anonymous pricing viewer lookup gets the guest state", async () => {
  const target = origin + "/api/dashboard/viewer";
  const referer = origin + "/pricing";
  const response = await serveGuestPricing(
    new Request(target, {
      headers: { referer, "sec-fetch-site": "same-origin" },
    }),
    token,
  );
  expect(response?.headers.get("cache-control")).toBe("private, no-store");
  expect(await response?.json()).toMatchObject({ kind: "guest" });
  const ineligible: HeadersInit[] = [
    {},
    {
      referer: "https://unrelated.example/pricing",
      "sec-fetch-site": "cross-site",
    },
    {
      referer,
      "sec-fetch-site": "same-origin",
      cookie: "better-auth.session_token=fixture",
    },
    {
      referer,
      "sec-fetch-site": "same-origin",
      authorization: "Bearer somebody",
    },
  ];
  for (const headers of ineligible)
    expect(
      await serveGuestPricing(new Request(target, { headers }), token),
    ).toBeNull();
});

test("wrong bytes, type, cookies and redirect responses return the incumbent route", async () => {
  const req = new Request(origin + "/pricing", {
    headers: { cookie: "theme=dark" },
  });
  for (const response of [
    new Response("changed", { headers: { "content-type": "text/html" } }),
    new Response(new Uint8Array(release.document.bytes + 1), {
      headers: { "content-type": "text/html" },
    }),
    new Response("wrong media", {
      headers: { "content-type": "application/json" },
    }),
    new Response("cookie", {
      headers: { "content-type": "text/html", "set-cookie": "private=data" },
    }),
    Response.redirect(new URL("/checkout", release.origin)),
  ]) {
    expect(
      await serveGuestPricing(req, token, async (url, options) => {
        expect(url.href).toBe(release.origin + "/pricing");
        expect(options.redirect).toBe("error");
        const headers = new Headers(options.headers);
        expect(headers.get("authorization")).toBe("Bearer " + token);
        expect(headers.has("cookie")).toBe(false);
        return response;
      }),
    ).toBeNull();
  }
});

test("the verified pricing assets are served independently of the Worker", async () => {
  for (const [path, asset] of Object.entries(release.assets)) {
    const file = Bun.file(new URL("../../public" + path, import.meta.url));
    expect(file.size).toBe(asset.bytes);
    expect(
      createHash("sha256")
        .update(await file.bytes())
        .digest("hex"),
    ).toBe(asset.sha256);
  }
});
