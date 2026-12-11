import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUDIT_END,
  blobPrefix,
  WRITE_END,
} from "../../src/server/rewrite-receipts/receipt";
import { sha256 } from "../../src/server/rewrite-receipts/storage";
import { slotPath } from "../../src/server/rewrite-candidate/ledger";
import { supplementPath } from "../../src/server/rewrite-candidate/supplement";
import { retainCandidateResults } from "./archive-candidate-results";
import type { SourceStageStore } from "./fixed-blob-archive";
const bytes = Buffer.from('{"synthetic":true}');
const digest = sha256(bytes);
const owner = "b".repeat(64);
function fixture(path: string) {
  const files = new Map([[path, { bytes, etag: '"fixture"' }]]);
  const removed: string[] = [];
  const store: SourceStageStore = {
    read: async (key) => files.get(key) ?? null,
    remove: async (key, etag) => {
      if (files.get(key)?.etag !== etag)
        throw Error("conditional delete mismatch");
      files.delete(key);
      removed.push(key);
    },
  };
  const readState = async (index: number) =>
    index === 0
      ? {
          admission: owner,
          slots: [
            "slot:0",
            owner + ":" + digest,
            "slot:1",
            owner + ":pending",
            "predicate:0",
            owner,
          ],
          witness: "stored:" + digest,
        }
      : { admission: null, slots: [], witness: null };
  return { files, removed, store, readState };
}

test("malformed Redis hashes cannot produce an archive ledger", async () => {
  const dir = await mkdtemp(join(tmpdir(), "candidate-invalid-"));
  const f = fixture(blobPrefix + supplementPath(0));
  try {
    for (const reply of [
      null,
      {},
      ["slot:0"],
      ["predicate:0", null],
      ["__proto__", owner],
      ["slot:16", owner + ":pending"],
      ["predicate:0", owner, "predicate:0", digest],
      ["predicate:1", "invalid"],
      ["slot:0", owner],
    ]) {
      await expect(
        retainCandidateResults(
          "archive",
          "witness",
          dir,
          f.store,
          async () => ({ admission: null, witness: null, slots: reply }),
          WRITE_END,
        ),
      ).rejects.toThrow();
      expect(await readdir(dir)).toEqual([]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checks all 768 slot paths and backs up unacknowledged states before any conditional removal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "candidate-slots-"));
  const path = blobPrefix + slotPath(0, 0);
  const f = fixture(path);
  try {
    expect(
      await retainCandidateResults(
        "archive",
        "slots",
        dir,
        f.store,
        f.readState,
        WRITE_END,
      ),
    ).toEqual({ checked: 768, retained: 1, absent: 767 });
    const saved: unknown = JSON.parse(
      await readFile(join(dir, "candidate-ledger.json"), "utf8"),
    );
    expect(saved).toHaveProperty("0.slots.1", owner + ":pending");
    await expect(
      retainCandidateResults(
        "remove-verified",
        "slots",
        dir,
        {
          ...f.store,
          read: async (key) => {
            if (key === blobPrefix + slotPath(47, 15))
              throw Error("last read interrupted");
            return f.store.read(key);
          },
        },
        f.readState,
        AUDIT_END,
      ),
    ).rejects.toThrow("last read interrupted");
    await writeFile(join(dir, "000.json"), "wrong");
    await expect(
      retainCandidateResults(
        "remove-verified",
        "slots",
        dir,
        f.store,
        f.readState,
        AUDIT_END,
      ),
    ).rejects.toThrow("backup differs");
    expect(f.removed).toEqual([]);
    await writeFile(join(dir, "000.json"), bytes);
    expect(
      await retainCandidateResults(
        "remove-verified",
        "slots",
        dir,
        f.store,
        f.readState,
        AUDIT_END,
      ),
    ).toEqual({ checked: 768, retained: 1, removed: 1 });
    expect(f.removed).toEqual([path]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("backs up all 48 supplement paths separately and refuses mismatched Redis acknowledgements", async () => {
  const dir = await mkdtemp(join(tmpdir(), "candidate-witness-"));
  const f = fixture(blobPrefix + supplementPath(0));
  try {
    await expect(
      retainCandidateResults(
        "archive",
        "witness",
        dir,
        f.store,
        f.readState,
        AUDIT_END,
      ),
    ).rejects.toThrow("expired");
    expect(
      await retainCandidateResults(
        "archive",
        "witness",
        dir,
        f.store,
        f.readState,
        WRITE_END,
      ),
    ).toEqual({ checked: 48, retained: 1, absent: 47 });
    const saved = await readFile(join(dir, "candidate-ledger.json"), "utf8");
    await writeFile(
      join(dir, "candidate-ledger.json"),
      saved.replace("stored:" + digest, "stored:" + owner),
    );
    await expect(
      retainCandidateResults(
        "remove-verified",
        "witness",
        dir,
        f.store,
        f.readState,
        AUDIT_END,
      ),
    ).rejects.toThrow("Redis ledger");
    expect(f.removed).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("retains the December 3 candidate ledger against all 816 isolated paths", async () => {
  const { NEXT_SEARCH_WINDOW } =
    await import("../../src/lib/search-observation-period");
  const w = (
    await import("../../src/server/rewrite-receipts/window")
  ).receiptWindow(NEXT_SEARCH_WINDOW);
  for (const kind of ["witness", "slots"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "next-candidate-"));
    const path =
      w.blobPrefix + (kind === "slots" ? slotPath(0, 0) : supplementPath(0));
    const f = fixture(path);
    try {
      const n = kind === "slots" ? 768 : 48;
      expect(
        await retainCandidateResults(
          "archive",
          kind,
          dir,
          f.store,
          f.readState,
          w.writeEnd,
          () => w.writeEnd,
          NEXT_SEARCH_WINDOW,
        ),
      ).toEqual({ checked: n, retained: 1, absent: n - 1 });
      await expect(
        retainCandidateResults(
          "remove-verified",
          kind,
          dir,
          f.store,
          f.readState,
          w.auditEnd,
        ),
      ).rejects.toThrow();
      expect(f.removed).toEqual([]);
      expect(
        await retainCandidateResults(
          "remove-verified",
          kind,
          dir,
          f.store,
          f.readState,
          w.auditEnd,
          () => w.auditEnd,
          NEXT_SEARCH_WINDOW,
        ),
      ).toEqual({ checked: n, retained: 1, removed: 1 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
