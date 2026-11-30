import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import { closePage, createPage, launchBrowser } from "./browser-page";

let browser: Browser;
let directory: string;
let server: string;
let script: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "pricing-plans-browser-"));
  for (const target of ["bun", "browser"] as const) {
    const build = await Bun.build({
      entrypoints: ["tests/browser/fixtures/pricing-plans.tsx"],
      target,
      define: { "process.env.NODE_ENV": '"production"' },
      plugins: [
        {
          name: "pricing-services",
          setup(builder) {
            // The server renders before any session exists; in the browser
            // the header's session request has already answered, as it
            // usually does before the pricing boundary hydrates.
            builder.onLoad({ filter: /src\/lib\/auth-client\.ts$/ }, () => ({
              contents:
                'export const useSession = () => typeof window === "undefined" ? { data: null, isPending: true } : { data: null, isPending: false }; export const authClient = {};',
              loader: "js",
            }));
            builder.onLoad(
              { filter: /src\/hooks\/use-billing-account\.ts$/ },
              () => ({
                contents:
                  'export const useBillingAccount = () => ({ state: { kind: "none" }, retry() {} });',
                loader: "js",
              }),
            );
            builder.onLoad(
              { filter: /src\/lib\/analytics\.ts$/ },
              async () => ({
                contents: await Bun.file(
                  "tests/browser/fixtures/analytics-stub.ts",
                ).text(),
                loader: "ts",
              }),
            );
            builder.onLoad(
              { filter: /src\/components\/AppProviders\.tsx$/ },
              () => ({
                contents:
                  "export function EnsureAppProviders({ children }) { return children; }",
                loader: "js",
              }),
            );
          },
        },
      ],
    });
    const output = build.outputs[0];
    if (!build.success || !output) throw new Error(build.logs.join("\n"));
    if (target === "browser") script = await output.text();
    else {
      server = join(directory, "server.mjs");
      await Bun.write(server, await output.text());
    }
  }
  browser = await launchBrowser();
}, 30_000);

afterAll(async () => {
  await browser?.close();
  await rm(directory, { recursive: true, force: true });
});

test("pricing plans hydrate without a mismatch when the session resolves first", async () => {
  const result = Bun.spawn(["bun", server], { stdout: "pipe", stderr: "pipe" });
  const [html, errors, status] = await Promise.all([
    new Response(result.stdout).text(),
    new Response(result.stderr).text(),
    result.exited,
  ]);
  if (status !== 0) throw new Error(errors);
  expect(html).toContain("Checking account...");
  const page = await createPage(browser);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(message.text());
  });
  try {
    await page.route("http://pricing.test/**", (route) =>
      new URL(route.request().url()).pathname === "/app.js"
        ? route.fulfill({ contentType: "text/javascript", body: script })
        : route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><body><script>globalThis.process={env:{NODE_ENV:"production"}}</script><div id="root">${html}</div><script type="module" src="/app.js"></script></body></html>`,
          }),
    );
    await page.goto("http://pricing.test/pricing");
    // After hydration the guest's sign-up links replace the pending buttons.
    await page
      .getByRole("link", { name: "Create Free Account", exact: true })
      .waitFor();
    expect(pageErrors).toEqual([]);
  } finally {
    await closePage(page);
  }
}, 20_000);
