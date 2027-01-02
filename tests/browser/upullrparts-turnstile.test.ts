import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Browser } from "playwright-core";
import { UpullRPartsTurnstile } from "../../src/server/ingestion/upullrparts-turnstile";
import { launchBrowser } from "./browser-page";

let browser: Browser;
beforeAll(async () => {
  browser = await launchBrowser();
});
afterAll(() => browser.close());

/** The V5.0 inventory page's widget, below the fold: opening the vehicle form
 * mounts it, each click issues one token, and a reset clears it. */
const WIDGET = `<!doctype html><button onclick="mount()">Search By Vehicle</button>
<div style="height:3000px"></div>
<script>
  let issued = 0, token = "";
  window.resets = 0;
  function mount() {
    const box = document.createElement("div");
    box.id = "upull-turnstile";
    box.style = "width:300px;height:65px";
    box.onclick = () => { token = "token-" + ++issued; window.upullTurnstileReady = true; };
    document.body.append(box);
  }
  function getTurnstileToken() { return window.upullTurnstileReady ? token : ""; }
  function refreshTurnstile() { window.resets++; token = ""; window.upullTurnstileReady = false; }
</script>`;

/** A page on the inventory address, served `html` with no network. */
async function inventoryPage(html: string) {
  const page = await browser.newPage();
  await page.route("**/*", (route) =>
    route.fulfill({ contentType: "text/html", body: html }),
  );
  await page.goto("https://upullrparts.com/inventory/");
  await page.getByText("Search By Vehicle").click();
  return page;
}

test("one page mints a fresh token per call, scrolling to the widget and resetting it after each", async () => {
  const page = await inventoryPage(WIDGET);
  const tokens: string[] = [];
  for (let n = 0; n < 3; n++)
    tokens.push(await UpullRPartsTurnstile.mint(page));
  expect(tokens).toEqual(["token-1", "token-2", "token-3"]);
  expect(await page.evaluate(() => Reflect.get(window, "resets"))).toBe(3);
  await page.close();
}, 15_000);

test("minting names the plugin script when the page's token functions are gone", async () => {
  const page = await inventoryPage(
    `<button>Search By Vehicle</button><script>window.upullTurnstileReady = true;</script>`,
  );
  await expect(UpullRPartsTurnstile.mint(page)).rejects.toThrow(
    "no longer defines getTurnstileToken and refreshTurnstile",
  );
  await page.close();
}, 15_000);
