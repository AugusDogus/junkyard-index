import { AuthPage } from "./contracts/auth-page.ts";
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
  let css = "";

  const html = await new HTMLRewriter()
    .on("style[data-tsr-inline-css]", {
      text(chunk) {
        css += chunk.text;
      },
    })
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
  expect(assets.some((href) => href.endsWith(".css"))).toBe(false);
  expect(css).toContain(".guest-card");
  expect(css).toContain("--font-brand");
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

test("serves canonical authentication documents while keeping the reset token out of SSR", async () => {
  for (const [page, heading] of [
    ["sign-in", "Sign in to Junkyard Index"],
    ["sign-up", "Create your Junkyard Index account"],
    ["forgot-password", "Forgot password"],
    ["reset-password", "Reset password"],
  ] as const) {
    const document = AuthPage.documentUrl(
      new URL(
        "/auth/" +
          page +
          "?token=sensitive-token&email=private-email&returnTo=%2Fsubscribe%3Ftier%3Dlite%26interval%3Dannual",
        AuthPage.site,
      ),
    );

    const response = await render(document.pathname + document.search, async () => {
      throw new Error("Unexpected document API read");
    });

    const html = await response.text();
    expect(html).toContain('rel="stylesheet"');
    expect(html).not.toContain("data-tsr-inline-css");

    expect(response.status).toBe(200);
    expect(html).toContain(heading);
    expect(html).toContain('rel="canonical" href="https://junkyardindex.com/auth/' + page + '"');
    expect(html).toContain('name="robots" content="noindex, follow"');
    expect(html).not.toContain("sensitive-token");
    expect(html).not.toContain("private-email");

    if (page === "sign-up") expect(html).toContain("Lite plan checkout");
  }
});
