import { expect, test } from "bun:test";
import { CrawlTraffic, crawlTraffic } from "./crawl-traffic";
import { createHash } from "node:crypto";
import { collectPypNative, pypArchiveWriter } from "./pyp-native-capture";
import type { PypNativeCheckpoint } from "./pyp-native-checkpoint";

const runId = "d38c53f6-28c8-4c9b-b7af-e245b27d6fbf";
const day = "2026-11-30";
const startedAt = Date.parse(day + "T10:00:00Z");
const bytes = new TextEncoder().encode("[]");
const checkpoint: PypNativeCheckpoint = {
  runId,
  sourceRunId: runId + ":pyp",
  priorHead: null,
  priorPages: 0,
  pages: 1,
  sourceStartedAt: startedAt,
  status: "complete",
  restart: false,
  snapshot: null,
};
const directory = {
  kind: "directory" as const,
  attemptId: "7b0ea6da-a314-465a-9d8c-54eb4c96f29f",
  receivedAt: startedAt + 1,
  body: bytes,
};
const page = {
  kind: "page" as const,
  attemptId: "5b3207cb-770f-41e4-a9ba-219cd4c28607",
  yard: "Riverside",
  page: 0,
  receivedAt: startedAt + 2,
  body: bytes,
};
const digest = (body: Uint8Array) =>
  createHash("sha256").update(body).digest("hex");

test("ordinary reads complete while retained bytes await transport, then seal exact native and canonical evidence", async () => {
  const delivery = Promise.withResolvers<void>();
  const calls: string[] = [];
  let saved: unknown;
  const worker = collectPypNative(
    runId,
    day,
    async (savedDay, kind, sha, data) => {
      expect(savedDay).toBe(day);
      expect(digest(data)).toBe(sha);
      calls.push(kind);
      if (kind === "bodies") await delivery.promise;
      else saved = JSON.parse(new TextDecoder().decode(data));
    },
  );
  await worker.capture(directory);
  await worker.capture(page);
  expect(calls).toEqual(["bodies", "bodies"]);
  const sealed = worker.seal(checkpoint);
  delivery.resolve();
  expect(await sealed).toMatch(/^[0-9a-f]{64}$/);
  expect(calls).toEqual(["bodies", "bodies", "checkpoints"]);
  expect(saved).toEqual({
    version: 1,
    source: "pyp",
    day,
    checkpoint,
    directory: {
      attemptId: directory.attemptId,
      receivedAt: directory.receivedAt,
      bytes: 2,
      sha256: digest(bytes),
    },
    pages: [
      {
        yard: page.yard,
        page: 0,
        body: {
          attemptId: page.attemptId,
          receivedAt: page.receivedAt,
          bytes: 2,
          sha256: digest(bytes),
        },
      },
    ],
  });
});

test("archive failure, missing pages, reused attempts and day drift hold the chain", async () => {
  const failed = collectPypNative(runId, day, async () => {
    throw new Error("offline");
  });
  await failed.capture(directory);
  await failed.capture(page);
  expect(await failed.seal(checkpoint)).toBeNull();
  for (const candidate of [
    [],
    [{ ...page, attemptId: directory.attemptId }],
    [{ ...page, receivedAt: startedAt + 86400000 }],
  ]) {
    const kinds: string[] = [];
    const worker = collectPypNative(runId, day, async (_day, kind) => {
      kinds.push(kind);
    });
    await worker.capture(directory);
    for (const row of candidate) await worker.capture(row);
    expect(await worker.seal(checkpoint)).toBeNull();
    expect(kinds).not.toContain("checkpoints");
  }
});

test("a response crossing the selected UTC day is never archived or sealed", async () => {
  const writes: string[] = [];
  const worker = collectPypNative(runId, day, async (savedDay, kind) => {
    writes.push(savedDay + "/" + kind);
  });
  await worker.capture(directory);
  await worker.capture({
    ...page,
    receivedAt: Date.parse("2026-12-01T00:00:00Z"),
  });
  expect(await worker.seal(checkpoint)).toBeNull();
  expect(writes).toEqual([day + "/bodies"]);
});

test("archive backlog withholds capture without waiting on ordinary requests", async () => {
  const transport = Promise.withResolvers<void>();
  let calls = 0;
  const collector = collectPypNative(runId, day, async () => {
    calls++;
    await transport.promise;
  });
  await collector.capture(directory);
  for (let i = 0; i < 5; i++)
    await collector.capture({
      ...page,
      page: i,
      attemptId: crypto.randomUUID(),
    });
  expect(calls).toBe(4);
  transport.resolve();
  expect(await collector.seal({ ...checkpoint, pages: 5 })).toBeNull();
});

test("the writer pins the project origin and requires a matching immutable readback", async () => {
  const expected = digest(bytes);
  for (const [status, etag, accepted] of [
    [204, '"' + expected + '"', true],
    [200, '"' + expected + '"', false],
    [204, '"other"', false],
  ] as const) {
    let calls = 0;
    const write = pypArchiveWriter("1".repeat(64), runId, async (url, init) => {
      calls++;
      expect(url).toBe(
        "https://junkyard-index-native-receipts.augusdogus.workers.dev/v1/pyp/" +
          day +
          "/" +
          runId +
          "/bodies/" +
          expected,
      );
      expect(init.method).toBe("PUT");
      expect(init.redirect).toBe("error");
      return new Response(null, { status, headers: { etag } });
    });
    if (accepted) await write(day, "bodies", expected, bytes);
    else
      await expect(write(day, "bodies", expected, bytes)).rejects.toThrow(
        "readback",
      );
    expect(calls).toBe(1);
  }
});

test("archive dispatch exits the ordinary yard traffic scope", async () => {
  const expected = digest(bytes);
  const traffic = new CrawlTraffic();
  const write = pypArchiveWriter("1".repeat(64), runId, async () => {
    await Promise.resolve();
    expect(crawlTraffic.getStore()).toBeUndefined();
    return new Response(null, {
      status: 204,
      headers: { etag: '"' + expected + '"' },
    });
  });
  await crawlTraffic.run(traffic, async () => {
    await write(day, "bodies", expected, bytes);
    expect(crawlTraffic.getStore()).toBe(traffic);
  });
});
