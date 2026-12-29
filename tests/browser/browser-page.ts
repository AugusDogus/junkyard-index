import { chromium, type Browser } from "playwright-core";

export function launchBrowser(): Promise<Browser> {
  return chromium.launch({
    headless: true,
    // CI uploads this folder when a test fails.
    tracesDir: process.env.BROWSER_TEST_ARTIFACTS,
  });
}
