import { expect, test } from "bun:test";
import { chromium } from "playwright-core";
import { DocumentTransport } from "./document-transport";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { observeOrdinaryBrowserPage } from "./ordinary-browser-observation";
import {
  compileOrdinaryProviderArchive,
  ordinaryProviderSnapshotDigest,
} from "./ordinary-provider-archive";
import {
  collectProviderReceipts,
  retainProviderDocument,
} from "./ordinary-provider-receipts";

const executablePath = process.env.NORTHWEST_BROWSER_TEST_BINARY;

test.skipIf(!executablePath)(
  "keeps browser navigation and same-origin fetch at their winning ordinals",
  async () => {
    if (!executablePath)
      throw new Error("Pass a Chrome executable for the loopback test");
    const html = "<html><head></head><body>AK01 test</body></html>";
    const sends: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        sends.push(new URL(request.url).pathname);
        return new Response(html, {
          headers: {
            "content-type": "text/html; charset=UTF-8",
            "cache-control": "no-store",
          },
        });
      },
    });
    const browser = await chromium.launch({
      executablePath,
      args: ["--no-sandbox"],
    });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const prepared = await DocumentTransport.preparePage(page, "none");
      prepared.ordinaryReceipt = await observeOrdinaryBrowserPage(page);
      const transport = DocumentTransport.browser(prepared, "fetch");
      const origin = server.url.origin;
      const runId = "57f1468f-f7bf-4a74-ae32-62b79bc7fa66";
      const step = { runId, stepId: "loopback", attempt: 1 };
      const chunks: { pathname: string; compressed: Uint8Array }[] = [];
      const receipts = collectProviderReceipts(
        "northwest",
        origin,
        step,
        async (pathname, compressed) => {
          chunks.push({ pathname, compressed });
        },
      );

      await receipts.run(async () => {
        for (const path of [
          "/search-inventory/",
          "/parts/makes/",
          "/search-inventory/",
        ]) {
          const signal = AbortSignal.timeout(3000);
          const response = await transport(origin + path, {
            signal,
            headers: { Accept: "text/html" },
          });
          const text = await readIPullUPullResponseText(
            response,
            "Northwest loopback",
            signal,
          );
          expect(text).toBe(html);
          retainProviderDocument(response, text);
        }
      });
      await receipts.checkpoint({
        before: "start",
        after: "terminal",
        pagesBefore: 0,
        pagesAfter: 3,
        snapshotSha256: ordinaryProviderSnapshotDigest([], []),
      });

      const result = compileOrdinaryProviderArchive(
        {
          source: "northwest",
          origin,
          runId,
          startCursor: "start",
          terminalCursor: "terminal",
          pages: 3,
        },
        chunks,
      );
      expect(
        result.documents.map(({ target }) => new URL(target).pathname),
      ).toEqual(sends);
      expect(sends).toEqual([
        "/search-inventory/",
        "/parts/makes/",
        "/search-inventory/",
      ]);
      const attempts = result.checkpoints.flatMap((chunk) => chunk.attempts);
      expect(
        new Set(attempts.map((attempt) => attempt.browser?.requestId)).size,
      ).toBe(3);
      expect(
        attempts.every(
          (attempt) => attempt.status === 200 && attempt.finishedAt !== null,
        ),
      ).toBe(true);
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
  20_000,
);
