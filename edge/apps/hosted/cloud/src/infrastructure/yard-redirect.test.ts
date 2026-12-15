import { expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { serveYardRedirect } from "./yard-redirect.ts";

const location = "/junkyards/texas/houston/make/ford/model/focus";
const url = new URL("https://example.test" + location);

const head = {
  title: "Ford & Focus",
  description: "21 vehicles",
  canonical: location,
  noIndexFollow: true,
};

const shell =
  '<html><head><title>YARD_DOCUMENT_TITLE</title><meta name="robots" content="index, follow"><meta name="description" content="YARD_DOCUMENT_DESCRIPTION"><link rel="canonical" href="https://junkyardindex.com/YARD_CANONICAL_PATH"></head><body><div data-yard-content></div></body></html>';

const defaultPage = "<html><head><title>Junkyard Index</title></head><body></body></html>";

const assets = {
  fetch(request: Request) {
    const path = new URL(request.url).pathname;

    if (path === "/build-data/yard-shell/index.html") return Promise.resolve(new Response(shell));

    if (path === "/home/index.html") return Promise.resolve(new Response(defaultPage));

    return Promise.resolve(new Response(null, { status: 404 }));
  },
};

function respond(metadata: typeof head | null, method = "GET") {
  return Effect.runPromise(
    serveYardRedirect(
      Response.json(metadata, { status: 308, headers: { location } }),
      assets,
      url,
      method,
    ),
  ).then(HttpServerResponse.toWeb);
}

test("uses the canonical head without the yard listing on an alias", async () => {
  const response = await respond(head);
  expect(response.status).toBe(308);
  expect(response.headers.get("location")).toBe(location);
  const html = await response.text();
  expect(html).toContain("<title>Ford &amp; Focus</title>");
  expect(html).toContain('content="noindex, follow"');
  expect(html).toContain('href="https://junkyardindex.com' + location + '"');
  expect(html).toEndWith("<body></body></html>");
});

test("keeps site defaults on an alias with no inventory and suppresses the HEAD body", async () => {
  expect(await (await respond(null)).text()).toBe(defaultPage);
  const response = await respond(head, "HEAD");
  expect(response.status).toBe(308);
  expect(response.headers.get("location")).toBe(location);
  expect(await response.text()).toBe("");
});

test("rejects metadata from another yard page", async () => {
  const result = await Effect.runPromiseExit(
    serveYardRedirect(
      Response.json(
        { ...head, canonical: location + "-other" },
        { status: 308, headers: { location } },
      ),
      assets,
      url,
      "GET",
    ),
  );

  expect(result._tag).toBe("Failure");
});
