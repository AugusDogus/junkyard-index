import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../../src/server/rewrite-receipts/storage";
import {
  AUDIT_END,
  filename,
  WRITE_END,
} from "../../src/server/rewrite-receipts/receipt";
import {
  retainObservationReceipts,
  type RetentionStore,
} from "./archive-observation-receipts";

test("requires a private verified backup of every surviving object before any conditional deletion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "receipt-archive-"));
  const sample = Buffer.from("synthetic receipt");
  const files = new Map([
    ["smoke.json", { bytes: sample, etag: '"test-etag"' }],
  ]);
  const store: RetentionStore = {
    states: async () => [
      "stored:" + sha256(sample),
      ...Array.from({ length: 98 }, () => null),
    ],
    read: async (r) => files.get(filename(r)) ?? null,
    remove: async (r, tag) => {
      expect(files.get(filename(r))?.etag).toBe(tag);
      files.delete(filename(r));
    },
  };
  try {
    expect(
      await retainObservationReceipts("archive", dir, store, WRITE_END),
    ).toEqual({ archived: 1, absent: 98 });
    await expect(
      retainObservationReceipts("remove-verified", dir, store, WRITE_END),
    ).rejects.toThrow("still open");
    await writeFile(join(dir, "smoke.json"), "corrupt backup");
    await expect(
      retainObservationReceipts("remove-verified", dir, store, AUDIT_END),
    ).rejects.toThrow("Backup digest differs");
    expect(files.size).toBe(1);
    await writeFile(join(dir, "smoke.json"), sample);
    files.set("ssr/47.json", {
      bytes: Buffer.from("unexpected"),
      etag: '"novel"',
    });
    await expect(
      retainObservationReceipts("remove-verified", dir, store, AUDIT_END),
    ).rejects.toThrow("differs from the backup");
    expect(files.has("smoke.json")).toBe(true);
    files.delete("ssr/47.json");
    expect(
      await retainObservationReceipts("remove-verified", dir, store, AUDIT_END),
    ).toEqual({ removed: 1, checked: 99 });
    expect(
      await retainObservationReceipts("remove-verified", dir, store, AUDIT_END),
    ).toEqual({ removed: 0, checked: 99 });
    expect(await readFile(join(dir, "smoke.json"))).toEqual(sample);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a retained December 3 sink cannot authorize retirement of the first window", async () => {
  const { NEXT_SEARCH_WINDOW } =
    await import("../../src/lib/search-observation-period");
  const { receiptWindow } =
    await import("../../src/server/rewrite-receipts/window");
  const { writeEnd, auditEnd } = receiptWindow(NEXT_SEARCH_WINDOW);
  const dir = await mkdtemp(join(tmpdir(), "next-receipt-"));
  const store: RetentionStore = {
    states: async () => Array.from({ length: 99 }, () => null),
    read: async () => null,
    remove: async () => {
      throw Error("unexpected removal");
    },
  };
  try {
    expect(
      await retainObservationReceipts(
        "archive",
        dir,
        store,
        writeEnd,
        NEXT_SEARCH_WINDOW,
      ),
    ).toEqual({ archived: 0, absent: 99 });
    await expect(
      retainObservationReceipts("remove-verified", dir, store, auditEnd),
    ).rejects.toThrow("another window");
    expect(
      await retainObservationReceipts(
        "remove-verified",
        dir,
        store,
        auditEnd,
        NEXT_SEARCH_WINDOW,
      ),
    ).toEqual({ checked: 99, removed: 0 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
