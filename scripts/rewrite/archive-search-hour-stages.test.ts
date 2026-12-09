import { NEXT_SEARCH_WINDOW } from "../../src/lib/search-observation-period";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sourceStagePath,
  sourceStagePaths,
} from "../../src/server/search-hour-blob";
import { BUYER_EXPIRY } from "../../src/server/search-hour-log";
import { retainSearchHourStages } from "./archive-search-hour-stages";
import type { SourceStageStore } from "./fixed-blob-archive";

const roster = sourceStagePaths();
const first = sourceStagePath({ kind: "buyer", index: 0 }, "log-1");
const last = sourceStagePath({ kind: "ssr", index: 47 }, "ssr");
const unexpected = sourceStagePath({ kind: "buyer", index: 0 }, "log-2");
const bytes = Buffer.from('{"synthetic":"sample"}');
const tag = '"fixture"';
const audit = Date.UTC(2026, 11, 10);
function fileFor(dir: string, path: string) {
  return join(dir, String(roster.indexOf(path)).padStart(3, "0") + ".json");
}
function fixture() {
  const files = new Map<string, { bytes: Uint8Array; etag: string }>([
    [first, { bytes, etag: tag }],
    [last, { bytes, etag: tag }],
  ]);
  const removed: string[] = [];
  const store: SourceStageStore = {
    read: async (path) => files.get(path) ?? null,
    remove: async (path, etag) => {
      if (files.get(path)?.etag !== etag)
        throw Error("Conditional deletion failed");
      removed.push(path);
      files.delete(path);
    },
  };
  return { files, removed, store };
}

test("archives partial source stages and independently verifies all 288 paths before any delete", async () => {
  const dir = await mkdtemp(join(tmpdir(), "source-stage-archive-"));
  const { files, removed, store } = fixture();
  try {
    await expect(
      retainSearchHourStages("archive", dir, store, BUYER_EXPIRY - 1),
    ).rejects.toThrow("collection window");
    expect(
      await retainSearchHourStages("archive", dir, store, BUYER_EXPIRY),
    ).toEqual({ checked: 288, retained: 2, absent: 286 });
    const index: unknown = JSON.parse(
      await readFile(join(dir, "manifest.json"), "utf8"),
    );
    expect(index).toHaveProperty("files.length", 288);
    expect(index).toHaveProperty("files." + roster.indexOf(first), {
      path: first,
      stored: {
        etag: tag,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      },
    });
    expect(index).toHaveProperty("files." + roster.indexOf(unexpected), {
      path: unexpected,
      stored: null,
    });
    expect((await lstat(join(dir, "manifest.json"))).mode & 0o777).toBe(0o600);
    expect((await lstat(fileFor(dir, last))).mode & 0o777).toBe(0o600);
    expect((await lstat(dir)).mode & 0o777).toBe(0o700);
    expect(await retainSearchHourStages("verify", dir, store, audit)).toEqual({
      checked: 288,
      retained: 2,
      absent: 286,
    });
    await expect(
      retainSearchHourStages("remove-verified", dir, store, audit - 1),
    ).rejects.toThrow("audit window");

    await writeFile(fileFor(dir, last), "wrong");
    await expect(
      retainSearchHourStages("remove-verified", dir, store, audit),
    ).rejects.toThrow("backup differs");
    await writeFile(fileFor(dir, last), bytes);
    files.set(unexpected, { bytes, etag: tag });
    await expect(
      retainSearchHourStages("remove-verified", dir, store, audit),
    ).rejects.toThrow("differs from retained backup");
    files.delete(unexpected);
    files.set(last, { bytes, etag: '"replacement"' });
    await expect(
      retainSearchHourStages("remove-verified", dir, store, audit),
    ).rejects.toThrow("differs from retained backup");
    expect(removed).toEqual([]);
    files.set(last, { bytes, etag: tag });
    await chmod(fileFor(dir, last), 0o644);
    await expect(
      retainSearchHourStages("remove-verified", dir, store, audit),
    ).rejects.toThrow("mode-0600");
    await rm(fileFor(dir, last));
    await symlink(fileFor(dir, first), fileFor(dir, last));
    await expect(
      retainSearchHourStages("remove-verified", dir, store, audit),
    ).rejects.toThrow();
    expect(removed).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("publishes the backup manifest only after rereading every remote object", async () => {
  const dir = await mkdtemp(join(tmpdir(), "source-stage-unpublished-"));
  const { store, removed } = fixture();
  let seen = 0;
  const changing = {
    ...store,
    read: async (path: string) => {
      if (path === last && ++seen === 2) return { bytes, etag: '"changed"' };
      return store.read(path);
    },
  };
  try {
    await expect(
      retainSearchHourStages("archive", dir, changing, BUYER_EXPIRY),
    ).rejects.toThrow("differs from retained backup");
    await expect(lstat(join(dir, "manifest.json"))).rejects.toThrow();
    expect(await readFile(fileFor(dir, first))).toEqual(bytes);
    expect(removed).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checks deletion at origin and resumes after interrupted conditional cleanup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "source-stage-resume-"));
  const { files, store, removed } = fixture();
  try {
    await retainSearchHourStages("archive", dir, store, BUYER_EXPIRY);
    await expect(
      retainSearchHourStages(
        "remove-verified",
        dir,
        {
          ...store,
          remove: async (path, etag) => {
            if (path !== last) await store.remove(path, etag);
          },
        },
        audit,
      ),
    ).rejects.toThrow("remains after conditional delete");
    expect(removed).toEqual([first]);
    expect(files.has(last)).toBe(true);
    expect(
      await retainSearchHourStages("remove-verified", dir, store, audit),
    ).toEqual({ checked: 288, retained: 2, removed: 1 });
    expect(
      await retainSearchHourStages("remove-verified", dir, store, audit),
    ).toEqual({ checked: 288, retained: 2, removed: 0 });
    expect(removed).toEqual([first, last]);
    expect(await readFile(fileFor(dir, first))).toEqual(bytes);
    expect(await readFile(fileFor(dir, last))).toEqual(bytes);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the Dec 3 manifest, deadlines and conditional cleanup belong to its own 288 paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "source-stage-dec03-"));
  const { files, store, removed } = fixture();
  const paths = sourceStagePaths(NEXT_SEARCH_WINDOW);
  const path = sourceStagePath(
    { windowStart: NEXT_SEARCH_WINDOW, kind: "ssr", index: 47 },
    "ssr",
  );
  const reads: string[] = [];
  files.set(path, { bytes, etag: tag });
  const watched = {
    ...store,
    read: async (name: string) => {
      reads.push(name);
      return store.read(name);
    },
  };
  const run = (mode: "archive" | "verify" | "remove-verified", now: number) =>
    retainSearchHourStages(mode, dir, watched, now, NEXT_SEARCH_WINDOW);
  const end = Date.UTC(2026, 11, 8),
    prune = Date.UTC(2026, 11, 12);
  try {
    await expect(run("archive", end - 1)).rejects.toThrow("collection window");
    expect(reads).toHaveLength(0);
    expect(await run("archive", end)).toEqual({
      checked: 288,
      retained: 1,
      absent: 287,
    });
    expect(reads).toEqual([...paths, ...paths]);
    const manifestPath = join(dir, "manifest.json");
    const manifest = await readFile(manifestPath, "utf8");
    expect(JSON.parse(manifest)).toMatchObject({
      windowStart: NEXT_SEARCH_WINDOW,
      files: paths.map((path) => ({ path })),
    });
    expect(await readFile(join(dir, "287.json"))).toEqual(bytes);
    reads.length = 0;
    await expect(
      retainSearchHourStages("archive", dir, watched, prune),
    ).rejects.toThrow("another window");
    await expect(
      retainSearchHourStages("remove-verified", dir, watched, prune),
    ).rejects.toThrow("another window");
    await expect(run("remove-verified", prune - 1)).rejects.toThrow(
      "audit window",
    );
    expect(reads).toHaveLength(0);
    expect(removed).toEqual([]);
    expect(await readFile(manifestPath, "utf8")).toBe(manifest);
    expect(await run("verify", prune)).toEqual({
      checked: 288,
      retained: 1,
      absent: 287,
    });
    files.set(path, { bytes, etag: '"changed"' });
    await expect(run("remove-verified", prune)).rejects.toThrow(
      "differs from retained backup",
    );
    expect(removed).toEqual([]);
    files.set(path, { bytes, etag: tag });
    expect(await run("remove-verified", prune)).toEqual({
      checked: 288,
      retained: 1,
      removed: 1,
    });
    expect(await run("remove-verified", prune)).toEqual({
      checked: 288,
      retained: 1,
      removed: 0,
    });
    expect(removed).toEqual([path]);
    expect(files.has(first)).toBe(true);
    expect(files.has(last)).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
