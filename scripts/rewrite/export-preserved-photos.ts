import { list } from "@vercel/blob";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DonorPhoto } from "../../src/server/ingestion/donor-photo";
import { DonorPhotoStore } from "../../src/server/ingestion/donor-photo-store";

const directory = process.argv[2];
const token = process.env.BLOB_READ_WRITE_TOKEN;

if (!directory || !token)
  throw new Error("Pass an output directory and set BLOB_READ_WRITE_TOKEN.");

const prefix = "donor-photos/";
const store = DonorPhotoStore.vercelBlob(token);

async function listPhotos() {
  const sizes = new Map<string, number>();
  let cursor: string | undefined;
  const cursors = new Set<string>();

  do {
    const page = await list({ prefix, cursor, token, limit: 1000 });
    for (const blob of page.blobs) {
      const hash = blob.pathname.slice(prefix.length);
      if (
        !blob.pathname.startsWith(prefix) ||
        !DonorPhoto.validHash(hash) ||
        sizes.has(hash)
      )
        throw new Error(
          "Unexpected or repeated donor photo key in the Blob listing.",
        );
      sizes.set(hash, blob.size);
    }

    if (!page.hasMore) break;
    cursor = page.cursor;
    if (!cursor || cursors.has(cursor))
      throw new Error("Incomplete donor photo listing. Retry the export.");
    cursors.add(cursor);
  } while (true);

  return [...sizes].sort(([left], [right]) => left.localeCompare(right));
}

await mkdir(directory, { recursive: true, mode: 0o700 });
const files = await listPhotos();
const manifest = [];

for (const [hash, size] of files) {
  const photo = await store.load(hash);
  if (!photo || photo.bytes.length !== size)
    throw new Error("Source bytes changed for " + hash + ". Retry the export.");

  await writeFile(join(directory, hash), photo.bytes, { mode: 0o600 });
  manifest.push([hash, size, photo.mime]);
}

if (JSON.stringify(await listPhotos()) !== JSON.stringify(files))
  throw new Error(
    "The donor photo roster changed during export. Retry before publishing.",
  );

const temp = join(directory, crypto.randomUUID() + ".tmp");
await writeFile(temp, JSON.stringify(manifest), { mode: 0o600 });
await rename(temp, join(directory, "manifest.json"));
console.log("Verified " + files.length + " preserved donor photos.");
