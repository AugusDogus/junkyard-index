import { expect, test } from "bun:test";
import server from "@junkyard-index/hosted-cloud-web/server";
import type { DocumentContext } from "./contracts/document.ts";

function render(path: string, apiFetch: DocumentContext["apiFetch"]) {
  const request = new Request("https://example.test" + path, {
    headers: { "user-agent": "Googlebot" },
  });

  return server.fetch(request, { context: { apiFetch } });
}

test("emitted search HTML includes the browse snapshot and deployable hydration assets", async () => {
  const reads: string[] = [];

  const response = await render("/search?q=00123", async (url) => {
    reads.push(String(url));

    return Response.json({
      regions: [{ name: "Alberta", href: "/junkyards/alberta" }],
      makes: [{ name: "Ford", href: "/cars/ford" }],
    });
  });

  const assets: string[] = [];

  const html = await new HTMLRewriter()
    .on('link[rel="modulepreload"], link[rel="stylesheet"], script[src]', {
      element(element) {
        const href = element.getAttribute("href") ?? element.getAttribute("src");

        if (href) assets.push(href);
      },
    })
    .transform(response)
    .text();

  expect(response.status).toBe(200);
  expect(reads).toEqual(["/api/dashboard/search-browse"]);
  expect(html).toContain('href="/junkyards/alberta"');
  expect(html).toContain('href="/cars/ford"');
  expect(html).toContain('name="robots" content="noindex, follow"');
  expect(html).toContain('rel="canonical" href="https://junkyardindex.com/search"');
  expect(html).toContain('href="/auth/sign-in?returnTo=%2Fsearch%3Fq%3D00123"');
  expect(html).toContain("Start search");
  expect(assets.some((href) => href.endsWith(".css"))).toBe(true);
  expect(assets.some((href) => href.endsWith(".js"))).toBe(true);

  for (const href of assets) {
    expect(href).toStartWith("/assets/");
    expect(await Bun.file(new URL("../dist/client" + href, import.meta.url)).exists()).toBe(true);
  }
});

test("a malformed browse snapshot leaves the search document usable and indexable", async () => {
  const response = await render("/search", async () =>
    Response.json({
      regions: [{ name: "Out of bounds", href: "https://example.test/invalid" }],
      makes: [],
    }),
  );

  const html = await response.text();

  expect(response.status).toBe(200);
  expect(html).toContain('name="robots" content="index, follow"');
  expect(html).toContain("Search salvage yard inventory");
  expect(html).not.toContain("Browse salvage yard inventory");
  expect(html).not.toContain("https://example.test/invalid");
});

test("checkout returns discard the session token before reading inventory or rendering links", async () => {
  let reads = 0;

  const response = await render(
    "/search?customer_session_token=example&other=discard",
    async () => {
      reads++;

      return new Response(null, { status: 404 });
    },
  );

  expect(response.status).toBe(307);
  expect(new URL(response.headers.get("location") ?? "", "https://example.test").href).toBe(
    "https://example.test/search?subscription=success",
  );
  expect(reads).toBe(0);
  expect(await response.text()).not.toContain("customer_session_token");
});
