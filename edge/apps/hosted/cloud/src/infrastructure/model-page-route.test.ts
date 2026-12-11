import { expect, test } from "bun:test";
import { Effect } from "effect";
import { serveModelPage } from "./model-page-route.ts";

const files = new Map([
  ["/cars/ford/f-150/index.html", "<html>F-150</html>"],
  ["/build-data/model-redirect/ford/f-150/index.html", "<html>F-150 redirect</html>"],
  [
    "/build-data/model-routes.json",
    JSON.stringify({
      makes: [
        { key: "FORD", slug: "ford", name: "Ford", models: [{ key: "F150", slug: "f-150" }] },
      ],
      retired: { "/cars/ford/pickup": "/cars/ford/f-150" },
    }),
  ],
]);

const assets = {
  fetch(request: Request) {
    const body = files.get(new URL(request.url).pathname);

    return Promise.resolve(
      new Response(request.method === "HEAD" ? null : body, {
        status: body === undefined ? 404 : 200,
      }),
    );
  },
};

const url = new URL("https://example.test/cars/ford/f-150");

test("serves a live model directly and redirects an alternate or retired spelling", async () => {
  for (const method of ["GET", "HEAD"]) {
    const page = await Effect.runPromise(serveModelPage(assets, url, "f%6Frd", "f-150", method));
    expect(page?.status).toBe(200);

    for (const spelling of ["f150", "pickup"]) {
      const alternate = await Effect.runPromise(
        serveModelPage(assets, url, "ford", spelling, method),
      );

      expect(alternate?.status).toBe(308);
      expect(alternate?.headers.location).toBe("/cars/ford/f-150");
    }

    const missing = await Effect.runPromise(serveModelPage(assets, url, "ford", "unknown", method));
    expect(missing).toBeNull();
  }
});

test("a lost canonical asset fails the lookup before returning a false 404", async () => {
  const damaged = {
    fetch(request: Request) {
      return new URL(request.url).pathname.startsWith("/cars/")
        ? Promise.resolve(new Response(null, { status: 404 }))
        : assets.fetch(request);
    },
  };

  const exit = await Effect.runPromiseExit(serveModelPage(damaged, url, "ford", "f-150", "GET"));
  expect(exit._tag).toBe("Failure");
});
