import { expect, spyOn, test } from "bun:test";
import { channel } from "node:diagnostics_channel";
import { configuredChesterfieldArchive } from "./chesterfield-archive-writer";
import {
  captureChesterfieldChunk,
  catalogRead,
  observeFetch,
  recordNative,
} from "./chesterfield-observed";

function recordPage(page: number) {
  const origin = "https://chesterfieldauto.com";
  const path = "/search-our-inventory-by-location?token=private";
  const read = catalogRead(origin + path, "page/" + page);
  const request = { origin, path, method: "POST" };
  observeFetch(read, () => {
    channel("undici:request:create").publish({ request });
    channel("undici:client:sendHeaders").publish({ request });
    channel("undici:request:headers").publish({
      request,
      response: { statusCode: 200, headers: [] },
    });
    channel("undici:request:trailers").publish({ request });
  });
  return recordNative(read, { kind: "html", bytes: Buffer.from("private") });
}

test.each([
  [409, "unexpected-status"],
  [503, "unexpected-status"],
  [204, "etag-mismatch"],
] as const)(
  "reports the first unverified archive upload for HTTP %i",
  async (status, reason) => {
    const savedEnv = process.env;
    process.env = {
      ...savedEnv,
      CHESTERFIELD_PASSIVE_CAPTURE: "true",
      CRAWL_BUDGET_ORIGIN:
        "https://junkyard-index-rewrite-crawlbudget-test.augusdogus.workers.dev",
      CRAWL_BUDGET_VERCEL_KEY: "a".repeat(64),
    };
    const send = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(status === 204 ? null : "private response", {
        status,
        headers: { etag: "private etag" },
      }),
    );
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const step = { runId: crypto.randomUUID(), stepId: "step", attempt: 1 };
      const ports = configuredChesterfieldArchive(
        step.runId,
        "private blob token",
      );
      if (!ports) throw Error("Expected archive to be configured");
      const value = { cursor: {}, pagesProcessed: 2, status: "complete" };
      let chunkId: string | undefined;
      let attemptId: string | null = null;
      const captured = await captureChesterfieldChunk(
        step,
        "0".repeat(64),
        {
          ...ports,
          async retain(journal) {
            expect(journal.complete).toBe(false);
            expect(journal.attempts).toHaveLength(2);
            chunkId = journal.chunkId;
          },
        },
        async () => {
          attemptId = recordPage(1);
          recordPage(2);
          return value;
        },
      );
      expect(captured).toEqual({ value, receipt: null });
      expect(send).toHaveBeenCalledTimes(1);
      expect(log.mock.calls).toEqual([
        [
          "Chesterfield private observed upload failed. Hold the day and reconcile the attempt with the private receiver using retained evidence only.",
          {
            chunkId,
            attemptId,
            reason,
            httpStatus: status,
            skippedQueuedUploads: 1,
          },
        ],
      ]);
    } finally {
      send.mockRestore();
      log.mockRestore();
      process.env = savedEnv;
    }
  },
);
