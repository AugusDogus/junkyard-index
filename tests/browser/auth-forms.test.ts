// The sign-in and sign-up forms as a phone fills them: AutoFill knows each
// field, and a buyer who picked a paid plan sees that checkout comes next.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Browser, Page } from "playwright-core";
import { closePage, createPage, launchBrowser } from "./browser-page";

let browser: Browser;
let script: string;

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: ["tests/browser/fixtures/auth-forms.tsx"],
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "auth-services",
        setup(builder) {
          // The forms only call the client when submitted.
          builder.onLoad({ filter: /src\/lib\/auth-client\.ts$/ }, () => ({
            contents: "export const signIn = {}; export const signUp = {};",
            loader: "js",
          }));
          builder.onLoad({ filter: /src\/lib\/analytics\.ts$/ }, async () => ({
            contents: await Bun.file(
              "tests/browser/fixtures/analytics-stub.ts",
            ).text(),
            loader: "ts",
          }));
          builder.onLoad({ filter: /next\/link\.js$/ }, () => ({
            contents:
              'import { createElement } from "react"; export default function Link({ href, prefetch, ...props }) { return createElement("a", { href, ...props }); }',
            loader: "js",
          }));
        },
      },
    ],
  });
  const output = build.outputs[0];
  if (!build.success || !output) throw new Error(build.logs.join("\n"));
  script = await output.text();
  browser = await launchBrowser();
}, 30_000);

afterAll(async () => {
  await browser?.close();
}, 30_000);

async function open(path: string): Promise<Page> {
  const page = await createPage(browser, {
    viewport: { width: 390, height: 844 },
  });
  await page.route("http://auth.test/**", (route) =>
    new URL(route.request().url()).pathname === "/app.js"
      ? route.fulfill({ contentType: "text/javascript", body: script })
      : route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body><script>globalThis.process={env:{NODE_ENV:"production"}}</script><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
        }),
  );
  await page.goto(`http://auth.test${path}`);
  await page.getByLabel("Email").waitFor();
  return page;
}

const autoComplete = (page: Page, label: string) =>
  page.getByLabel(label, { exact: true }).getAttribute("autocomplete");

test("sign-up after choosing a plan says its checkout comes next", async () => {
  const page = await open(
    `/auth/sign-up?returnTo=${encodeURIComponent("/subscribe?tier=full&interval=annual")}`,
  );
  try {
    await page
      .getByText("Next: Full plan checkout ($60/yr)")
      .waitFor({ timeout: 3000 });
  } finally {
    await closePage(page);
  }
}, 30_000);

test("sign-up from anywhere else names no plan", async () => {
  const page = await open("/auth/sign-up?returnTo=%2Fsearch");
  try {
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(resolve)),
    );
    expect(await page.getByText(/^Next:/).count()).toBe(0);
  } finally {
    await closePage(page);
  }
}, 30_000);

test("sign-up fields tell AutoFill what they hold", async () => {
  const page = await open("/auth/sign-up");
  try {
    expect(await autoComplete(page, "Name")).toBe("name");
    expect(await autoComplete(page, "Email")).toBe("email");
    expect(await autoComplete(page, "Password")).toBe("new-password");
  } finally {
    await closePage(page);
  }
}, 30_000);

test("sign-in fields tell AutoFill what they hold", async () => {
  const page = await open("/auth/sign-in");
  try {
    expect(await autoComplete(page, "Email")).toBe("email");
    expect(await autoComplete(page, "Password")).toBe("current-password");
  } finally {
    await closePage(page);
  }
}, 30_000);
