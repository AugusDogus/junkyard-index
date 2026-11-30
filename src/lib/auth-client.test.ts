import { expect, test } from "bun:test";

test("the auth client ships without Polar's embedded checkout", async () => {
  // Checkout is a same-tab redirect to Polar; the embed script (36 KB) would
  // load on every page that signs in, prices plans or searches.
  const build = await Bun.build({
    entrypoints: [new URL("./auth-client.ts", import.meta.url).pathname],
    target: "browser",
    define: { "process.env.NEXT_PUBLIC_APP_URL": '"https://example.test"' },
  });
  expect(build.logs.filter((log) => log.level === "error")).toEqual([]);
  const sources = await Promise.all(
    build.outputs.map((output) => output.text()),
  );
  const bundle = sources.join("\n");
  expect(bundle).not.toContain("data-polar-checkout");
  expect(bundle).not.toContain("checkoutEmbed");
});
