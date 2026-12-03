import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { proxy, config } from "./proxy";

describe("settings auth destination", () => {
  for (const path of [
    "/settings/billing",
    "/settings/notifications?from=search",
    "/settings/account",
    "/settings/searches",
  ]) {
    test(`forwards the requested destination ${path}`, async () => {
      const response = await proxy(
        new NextRequest(`https://app.example${path}`, {
          headers: { "x-settings-return-to": "https://evil" },
        }),
      );
      expect(
        response.headers.get("x-middleware-request-x-settings-return-to"),
      ).toBe(path);
      expect(config.matcher).toContain("/settings/:path*");
    });
  }
  test("still sends signed-in homepage visits to search", async () => {
    const response = await proxy(
      new NextRequest("https://app.example/", {
        headers: { cookie: "better-auth.session_token=session" },
      }),
    );
    expect(response.headers.get("location")).toBe("https://app.example/search");
  });
  test("keeps the yard map and Next Flight outside the pricing matcher", async () => {
    // Next's matcher helper sets up AsyncLocalStorage state that breaks later
    // test files in the same Bun process, so it runs in a child.
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
        import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
        const { config } = await import(${JSON.stringify(new URL("./proxy.ts", import.meta.url).pathname)});
        const cookies = { "better-auth.session_token": "session" };
        const cases = [
          { url: "/map", cookies },
          { url: "/", cookies },
          { url: "/pricing" },
          { url: "/pricing", headers: { rsc: "1" } },
          { url: "/pricing", headers: { "next-router-prefetch": "1" } },
          { url: "/pricing?_rsc=fixture" },
          { url: "/_astro/public.CozDiqVv.css" },
        ];
        process.stdout.write(JSON.stringify(cases.map((value) => unstable_doesMiddlewareMatch({ config, ...value }))));
      `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [output, errors, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(errors).toBe("");
    expect(exitCode).toBe(0);
    expect(output).toBe("[false,true,true,false,false,false,false]");
  });
});

test("excludes Next Flight requests before Proxy normalization", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
      import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
      const { config } = await import(${JSON.stringify(new URL("./proxy.ts", import.meta.url).pathname)});
      const path = "/junkyards/texas/195-used-auto-parts-killeen";
      const matches = (url, headers) => unstable_doesMiddlewareMatch({config, url, headers});
      process.stdout.write(JSON.stringify([
        matches(path),
        matches(path + "/page/2"),
        matches(path + "/page/3"),
        matches(path + "/make/ford"),
        matches(path + "?_rsc=fixture"),
        matches(path + "/page/2", {rsc:"1"}),
        matches(path, {"next-router-prefetch":"1"}),
        matches(path, {"next-router-segment-prefetch":"/_tree"}),
      ]));
      `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [output, errors, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(errors).toBe("");
  expect(exitCode).toBe(0);
  expect(output).toBe("[true,true,false,false,false,false,false,false]");
});

test("selects Astro terms only for eligible document reads", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
      import { NextRequest } from "next/server";
      import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
      const { config, proxy } = await import(${JSON.stringify(new URL("./proxy.ts", import.meta.url).pathname)});
      const path = "/terms";
      const query = "?utm_source=fixture&ref=one&ref=two";
      const asset = "/_rewrite/terms/2026-08-24.html";
      process.env.JUNKYARD_ASTRO_TERMS_PATH = asset;
      const headers = [
        "rsc", "next-router-prefetch", "next-router-segment-prefetch",
        "next-router-state-tree", "next-url", "next-action", "x-nextjs-data",
        "authorization",
      ];
      const cookies = [
        "better-auth.session_token", "__Secure-better-auth.session_token",
        "better-auth-session_token", "__Secure-better-auth-session_token",
      ];
      const match = (url, extras = {}) => unstable_doesMiddlewareMatch({ config, url, ...extras });
      const outsideMatcher = [
        ...headers.map(name => match(path, { headers: {[name]: "fixture"} })),
        ...cookies.map(name => match(path, { cookies: {[name]: "fixture"} })),
        match(path + "?_rsc=fixture"),
        match(path + "/neighbor"),
        match(asset),
      ].every(result => result === false);
      const request = (method, suffix = "") => new NextRequest("https://app.example" + path + suffix, { method });
      const methods = {};
      for (const method of ["GET", "HEAD", "POST", "OPTIONS", "PUT", "PATCH", "DELETE"]) {
        const response = await proxy(request(method, query));
        methods[method] = response.headers.get("x-middleware-rewrite") ?? response.headers.get("x-middleware-next");
      }
      delete process.env.JUNKYARD_ASTRO_TERMS_PATH;
      const unavailable = await proxy(request("GET"));
      process.stdout.write(JSON.stringify({
        outsideMatcher,
        queryMatched: match(path + query),
        methods,
        unavailable: unavailable.headers.get("x-middleware-next"),
      }));
      `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [output, errors, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const destination =
    "https://app.example/_rewrite/terms/2026-08-24.html?utm_source=fixture&ref=one&ref=two";

  expect(errors).toBe("");
  expect(exitCode).toBe(0);
  expect(JSON.parse(output)).toEqual({
    outsideMatcher: true,
    queryMatched: true,
    methods: {
      GET: destination,
      HEAD: destination,
      POST: "1",
      OPTIONS: "1",
      PUT: "1",
      PATCH: "1",
      DELETE: "1",
    },
    unavailable: "1",
  });
});

describe("malformed percent-encoding", () => {
  // Next throws while decoding a dynamic segment such as /chains/%FF before
  // any page code runs, and Vercel answered 500 (prod, 12-02 and 12-03).
  const malformed = [
    "/chains/%FF",
    "/junkyards/%FF",
    "/junkyards/texas/%FF",
    "/junkyards/texas/195-used-auto-parts-killeen/make/%FF",
    "/cars/%FF",
    "/cars/ford/%FF",
    "/inventory/%FF",
    "/saved-searches/%FF/edit",
    "/admin/sources/%FF",
    "/auth/%FF",
    "/settings/%E0%A4%A",
  ];

  for (const path of malformed) {
    test(`sends ${path} to the not-found page`, async () => {
      const response = await proxy(
        new NextRequest(`https://app.example${path}`, {
          headers: { cookie: "better-auth.session_token=session" },
        }),
      );
      expect(response.headers.get("x-middleware-rewrite")).toBe(
        "https://app.example/_malformed-path",
      );
      expect(response.headers.get("location")).toBeNull();
    });
  }

  test("leaves well-formed encoded paths to their pages", async () => {
    const response = await proxy(
      new NextRequest("https://app.example/chains/caf%C3%A9", {
        headers: { cookie: "better-auth.session_token=session" },
      }),
    );
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("location")).toBeNull();
  });

  test("matches only paths that carry a percent sign", async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
        import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
        const { config } = await import(${JSON.stringify(new URL("./proxy.ts", import.meta.url).pathname)});
        const urls = ${JSON.stringify([...malformed, "/chains/lkq", "/cars/ford/f-150", "/junkyards/texas"])};
        process.stdout.write(JSON.stringify(urls.map((url) => unstable_doesMiddlewareMatch({ config, url }))));
      `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [output, errors, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(errors).toBe("");
    expect(exitCode).toBe(0);
    expect(JSON.parse(output)).toEqual([
      ...malformed.map(() => true),
      false,
      false,
      false,
    ]);
  });
});
