import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AlgoliaLedger,
  runFlow,
  type Run,
} from "../../scripts/walkthrough/harness";
import { launchBrowser } from "./browser-page";

test("walkthrough searches can fetch keys without sending fixture observations", async () => {
  const received: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/")) received.push(path);
      return new Response("fixture", {
        headers: { "content-type": "text/html" },
      });
    },
  });
  const browser = await launchBrowser();
  const outDir = await mkdtemp(join(tmpdir(), "walkthrough-"));
  try {
    const run: Run = {
      browser,
      target: "live",
      baseUrl: server.url.origin,
      outDir,
      vehicles: [],
      ledger: new AlgoliaLedger(),
      checks: [],
      consoleEntries: [],
    };
    await runFlow(run, "search", "desktop", async ({ page }) => {
      await page.goto(run.baseUrl);
      await page.evaluate(async () => {
        await fetch("/api/search-key");
        await fetch("/api/search-observations", { method: "POST" });
      });
    });
    expect(run.checks.filter((check) => check.status === "FAIL")).toEqual([]);
    expect(received).toEqual(["/api/search-key"]);
  } finally {
    await browser.close();
    server.stop(true);
    await rm(outDir, { recursive: true, force: true });
  }
});
