import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { proxy, config } from "./proxy";
import release from "./server/guest-pricing-release.json";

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
    expect(output).toBe("[false,true,true,false,false,false]");
  });
});

test("only the approved pricing release assets have literal Proxy matchers", () => {
  const assetMatchers = config.matcher.filter(
    (entry) => typeof entry === "string" && entry.startsWith("/_astro/"),
  );
  expect(assetMatchers).toEqual(Object.keys(release.assets));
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
