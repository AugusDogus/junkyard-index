import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HomePricing } from "./HomePricing";

test("home pricing ships without the app providers, session, or billing clients", async () => {
  const build = await Bun.build({
    entrypoints: [new URL("./HomePricing.tsx", import.meta.url).pathname],
    target: "browser",
    packages: "external",
    metafile: true,
  });
  if (!build.success || !build.metafile) throw new Error(build.logs.join("\n"));
  const inputs = Object.keys(build.metafile.inputs);
  for (const module of [
    "src/components/AppProviders.tsx",
    "src/lib/auth-client.ts",
    "src/trpc/react.tsx",
    "src/hooks/use-billing-account.ts",
  ]) {
    expect(inputs.filter((input) => input.endsWith(module))).toEqual([]);
  }
});

test("home pricing offers every plan to the guest who lands there", () => {
  const html = renderToStaticMarkup(<HomePricing />);
  expect(html).toContain('href="/auth/sign-up"');
  expect(html).toContain(">Create Free Account<");
  expect(html).toMatch(/href="\/auth\/sign-up\?returnTo=[^"]+"[^>]*>Get Lite</);
  expect(html).toMatch(/href="\/auth\/sign-up\?returnTo=[^"]+"[^>]*>Get Full</);
  expect(html).toContain('aria-pressed="true"');
  expect(html).not.toContain("Checking account...");
});
