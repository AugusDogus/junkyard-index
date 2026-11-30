import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { del, get } from "@vercel/blob";
import { Redis } from "@upstash/redis";
import { z } from "zod/v4";
import {
  AUDIT_END,
  blobPrefix,
  byteLimit,
  DIGEST,
  filename,
  type Receipt,
  statusKey,
  WINDOW_START,
  WRITE_END,
} from "../../src/server/rewrite-receipts/receipt";

const digest = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const entries: Receipt[] = [{ kind: "smoke" }];
for (const kind of ["buyer", "ssr"] as const) {
  for (let index = 0; index < 48; index++) entries.push({ kind, index });
  entries.push({ kind: "final", series: kind });
}
const roster = entries.map(filename);
const manifest = z
  .strictObject({
    version: z.literal(1),
    windowStart: z.literal(WINDOW_START),
    files: z
      .array(
        z.strictObject({
          key: z.string(),
          sha256: z.string().regex(DIGEST).nullable(),
        }),
      )
      .length(roster.length),
  })
  .refine((m) => m.files.every((f, index) => f.key === roster[index]));

export type RetentionStore = {
  read: (
    receipt: Receipt,
  ) => Promise<{ etag: string; bytes: Uint8Array<ArrayBuffer> } | null>;
  states: () => Promise<readonly (string | null)[]>;
  remove: (receipt: Receipt, etag: string) => Promise<void>;
};

async function privateDirectory(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0)
    throw Error("Use a private directory that is not a symlink: " + dir);
}

async function existingFile(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || (info.mode & 0o077) !== 0)
    throw Error("Expected a private regular archive file: " + path);
  return readFile(path);
}

async function preserve(path: string, bytes: Uint8Array) {
  const temporary = path + "." + randomUUID() + ".tmp";
  await writeFile(temporary, bytes, { flag: "wx", mode: 0o600, flush: true });
  try {
    try {
      await link(temporary, path);
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "EEXIST")
      )
        throw error;
    }
    if (digest(await existingFile(path)) !== digest(bytes))
      throw Error("Existing backup differs: " + path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function retainObservationReceipts(
  mode: "archive" | "remove-verified",
  dir: string,
  store: RetentionStore,
  now: number,
) {
  if (!isAbsolute(dir))
    throw Error(
      "Use an absolute private archive directory on durable storage.",
    );
  if (mode === "archive" && (now < WRITE_END || now >= AUDIT_END))
    throw Error(
      "Archive after the last writes and before the Redis digest reservations expire.",
    );
  if (mode === "remove-verified" && now < AUDIT_END)
    throw Error("The receipt audit window is still open.");
  await privateDirectory(dir);
  for (const series of ["buyer", "ssr"])
    await privateDirectory(join(dir, series));
  const manifestPath = join(dir, "manifest.json");
  if (mode === "archive") {
    const states = await store.states();
    if (states.length !== roster.length)
      throw Error("Redis did not return the full receipt roster.");
    const files = [];
    for (const [index, entry] of entries.entries()) {
      const key = filename(entry);
      const stored = await store.read(entry);
      const sha256 = stored ? digest(stored.bytes) : null;
      if (states[index] !== (sha256 ? "stored:" + sha256 : null))
        throw Error(
          "Redis and private Blob disagree on " +
            key +
            ". Resolve the pending receipt before archival.",
        );
      if (stored) await preserve(join(dir, key), stored.bytes);
      files.push({ key, sha256 });
    }
    await preserve(
      manifestPath,
      Buffer.from(
        JSON.stringify({ version: 1, windowStart: WINDOW_START, files }),
      ),
    );
    return {
      archived: files.filter((f) => f.sha256 !== null).length,
      absent: files.filter((f) => f.sha256 === null).length,
    };
  }
  const backup = manifest.parse(
    JSON.parse((await existingFile(manifestPath)).toString("utf8")),
  );
  const removal: { entry: Receipt; etag: string }[] = [];
  for (const [index, entry] of entries.entries()) {
    const record = backup.files[index];
    if (!record) throw Error("Missing archive manifest entry.");
    if (
      record.sha256 &&
      digest(await existingFile(join(dir, record.key))) !== record.sha256
    )
      throw Error("Backup digest differs for " + record.key);
    const stored = await store.read(entry);
    if (!stored) continue; // An interrupted cleanup can restart after any confirmed deletion.
    if (digest(stored.bytes) !== record.sha256)
      throw Error("Private Blob differs from the backup for " + record.key);
    removal.push({ entry, etag: stored.etag });
  }
  for (const { entry, etag } of removal) {
    await store.remove(entry, etag);
    if (await store.read(entry))
      throw Error(
        "Private Blob still contains " +
          filename(entry) +
          ". Retry verified cleanup.",
      );
  }
  return { removed: removal.length, checked: roster.length };
}

if (import.meta.main) {
  const [mode, dir] = process.argv.slice(2);
  if ((mode !== "archive" && mode !== "remove-verified") || !dir)
    throw Error(
      "Pass archive or remove-verified and the durable private archive directory.",
    );
  const token = z.string().min(1).parse(process.env.BLOB_READ_WRITE_TOKEN);
  const store: RetentionStore = {
    states: async () =>
      Redis.fromEnv().mget<(string | null)[]>(...roster.map(statusKey)),
    read: async (receipt) => {
      const pathname = blobPrefix + filename(receipt);
      const blob = await get(pathname, {
        access: "private",
        token,
        useCache: false,
      });
      if (!blob) return null;
      if (
        blob.statusCode !== 200 ||
        blob.blob.pathname !== pathname ||
        blob.blob.size > byteLimit(receipt)
      )
        throw Error("Private receipt metadata differs: " + pathname);
      const bytes = new Uint8Array(
        await new Response(blob.stream).arrayBuffer(),
      );
      if (bytes.byteLength !== blob.blob.size)
        throw Error("Partial private receipt: " + pathname);
      return { bytes, etag: blob.blob.etag };
    },
    remove: async (receipt, etag) =>
      del(blobPrefix + filename(receipt), { token, ifMatch: etag }),
  };
  console.log(await retainObservationReceipts(mode, dir, store, Date.now()));
}
