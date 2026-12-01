import { del, get } from "@vercel/blob";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod/v4";
import {
  SOURCE_STAGE_BYTES,
  sourceStagePaths,
} from "../../src/server/search-hour-blob";
import { boundedText } from "../../src/server/search-hour-transfer";
import {
  BUYER_EXPIRY,
  BUYER_WINDOW_START,
} from "../../src/server/search-hour-log";

const pruneAfter = Date.UTC(2026, 11, 10);
const etag = z
  .string()
  .regex(/^(?:"[A-Za-z0-9._:-]{1,200}"|[A-Za-z0-9._:-]{1,200})$/u);
const stamp = z.strictObject({
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  bytes: z.number().int().positive(),
  etag,
});
const archive = z.strictObject({
  version: z.literal(1),
  windowStart: z.literal(BUYER_WINDOW_START),
  files: z
    .array(z.strictObject({ path: z.string(), stored: stamp.nullable() }))
    .max(768),
});
export const modes = z.enum(["archive", "verify", "remove-verified"]);
type ObjectCopy = { bytes: Uint8Array; etag: string };
export type SourceStageStore = {
  read: (path: string) => Promise<ObjectCopy | null>;
  remove: (path: string, etag: string) => Promise<void>;
};

const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const filename = (index: number) => String(index).padStart(3, "0") + ".json";
const hasCode = (error: unknown, code: string) =>
  error instanceof Error && "code" in error && error.code === code;

export async function diskCopy(path: string, sizeLimit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.size > sizeLimit
    )
      throw Error("Expected a bounded mode-0600 archive file at " + path);
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export async function preserve(path: string, bytes: Uint8Array) {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, bytes, { flag: "wx", mode: 0o600, flush: true });
    try {
      await link(temp, path);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    }
    if (!(await diskCopy(path, bytes.byteLength)).equals(bytes))
      throw Error("Existing archive file differs at " + path);
  } finally {
    await rm(temp, { force: true });
  }
}

function describe(copy: ObjectCopy) {
  return stamp.parse({
    bytes: copy.bytes.byteLength,
    etag: copy.etag,
    sha256: digest(copy.bytes),
  });
}

export async function retainSearchHourStages(
  mode: z.infer<typeof modes>,
  directory: string,
  store: SourceStageStore,
  now: number,
) {
  return retainFixedBlobs(mode, directory, store, now, {
    paths: sourceStagePaths(),
    count: 288,
    limit: SOURCE_STAGE_BYTES,
  });
}

export async function privateDirectory(directory: string, create: boolean) {
  if (!isAbsolute(directory))
    throw Error("Supply an absolute directory on private durable storage.");
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700)
    throw Error("Expected a mode-0700 private archive directory.");
}

export async function retainFixedBlobs(
  mode: z.infer<typeof modes>,
  directory: string,
  store: SourceStageStore,
  now: number,
  collection: {
    paths: readonly string[];
    count: number;
    limit: number;
    verifyStamp?: (index: number, digest: string | null) => void;
  },
) {
  if (now < BUYER_EXPIRY)
    throw Error("The source-stage collection window is still open.");
  if (mode === "remove-verified" && now < pruneAfter)
    throw Error("The source-stage audit window is still open.");
  await privateDirectory(directory, mode === "archive");
  const { paths, count, limit } = collection;
  if (paths.length !== count || new Set(paths).size !== count)
    throw Error("Incomplete fixed blob roster.");
  const manifestPath = join(directory, "manifest.json");
  let manifest: z.infer<typeof archive>;
  if (mode === "archive") {
    const files = [];
    for (const [i, path] of paths.entries()) {
      const copy = await store.read(path);
      const stored = copy && describe(copy);
      if (stored && stored.bytes > limit)
        throw Error("Private blob exceeds its archive bound at " + path);
      if (copy) await preserve(join(directory, filename(i)), copy.bytes);
      files.push({ path, stored });
    }
    manifest = archive.parse({
      version: 1,
      windowStart: BUYER_WINDOW_START,
      files,
    });
  } else {
    manifest = archive.parse(
      JSON.parse((await diskCopy(manifestPath, 192 * 1024)).toString("utf8")),
    );
  }
  const removal: { path: string; etag: string }[] = [];
  if (manifest.files.length !== count)
    throw Error("Incomplete archive manifest.");
  let retained = 0;
  // Finish the entire disk and remote preflight before the first deletion.
  for (const [i, { path, stored }] of manifest.files.entries()) {
    if (path !== paths[i])
      throw Error("Source-stage manifest roster differs at index " + i);
    collection.verifyStamp?.(i, stored?.sha256 ?? null);
    const file = join(directory, filename(i));
    if (stored) {
      const bytes = await diskCopy(file, limit);
      if (bytes.byteLength !== stored.bytes || digest(bytes) !== stored.sha256)
        throw Error("Retained source-stage backup differs for " + path);
      retained++;
    } else {
      try {
        await lstat(file);
        throw Error("Unexpected archive file for absent stage " + path);
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
    }
    const copy = await store.read(path);
    if (!copy) {
      if (stored && mode !== "remove-verified")
        throw Error("Archived source stage is missing at " + path);
      continue; // Cleanup can resume after a previous conditional delete.
    }
    if (
      !stored ||
      copy.etag !== stored.etag ||
      copy.bytes.byteLength !== stored.bytes ||
      digest(copy.bytes) !== stored.sha256
    )
      throw Error("Source stage differs from retained backup for " + path);
    removal.push({ path, etag: stored.etag });
  }
  if (mode === "archive") {
    const dir = await open(directory, "r");
    try {
      await dir.sync();
      await preserve(manifestPath, Buffer.from(JSON.stringify(manifest)));
      await dir.sync();
    } finally {
      await dir.close();
    }
  }
  if (mode !== "remove-verified")
    return { checked: paths.length, retained, absent: paths.length - retained };
  for (const entry of removal) {
    await store.remove(entry.path, entry.etag);
    if (await store.read(entry.path))
      throw Error(
        "Source stage remains after conditional delete at " + entry.path,
      );
  }
  return { checked: paths.length, retained, removed: removal.length };
}

export function privateStageStore(
  token: string,
  limit = SOURCE_STAGE_BYTES,
): SourceStageStore {
  return {
    read: async (pathname) => {
      const result = await get(pathname, {
        access: "private",
        headers: { "accept-encoding": "identity" },
        useCache: false,
        token,
        abortSignal: AbortSignal.timeout(15_000),
      });
      if (!result) return null;
      if (result.statusCode !== 200)
        throw Error("Incomplete private source-stage response for " + pathname);
      const { blob, headers, stream } = result;
      // The SDK reports a successful ranged GET as statusCode 200 as well.
      if (
        headers.has("content-range") ||
        (headers.get("content-encoding") ?? "identity").toLowerCase() !==
          "identity"
      ) {
        await stream.cancel();
        throw Error(
          "Expected a complete identity representation for " + pathname,
        );
      }
      if (
        blob.pathname !== pathname ||
        blob.contentType.split(";")[0]?.trim().toLowerCase() !==
          "application/json" ||
        !Number.isSafeInteger(blob.size) ||
        blob.size <= 0 ||
        blob.size > limit ||
        !etag.safeParse(blob.etag).success
      ) {
        await stream.cancel();
        throw Error("Invalid private source-stage metadata for " + pathname);
      }
      const text = await boundedText(stream, blob.size);
      const bytes = Buffer.from(text);
      if (bytes.length !== blob.size)
        throw Error("Incomplete private source-stage body for " + pathname);
      const value: unknown = JSON.parse(text);
      if (value === null || typeof value !== "object" || Array.isArray(value))
        throw Error("Expected a JSON source-stage object for " + pathname);
      return { bytes, etag: blob.etag };
    },
    remove: (path, tag) =>
      del(path, {
        token,
        ifMatch: tag,
        abortSignal: AbortSignal.timeout(15_000),
      }),
  };
}

if (import.meta.main) {
  const [mode, directory] = z
    .tuple([modes, z.string().min(1)])
    .parse(process.argv.slice(2));
  const token = z.string().min(1).parse(process.env.BLOB_READ_WRITE_TOKEN);
  console.log(
    await retainSearchHourStages(
      mode,
      directory,
      privateStageStore(token),
      Date.now(),
    ),
  );
}
