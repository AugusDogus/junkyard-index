import { constants } from "node:fs";
import { link, lstat, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CaptureFailed } from "./private-capture.ts";

export async function requirePrivateDirectory(directory: string) {
  const info = await lstat(directory);

  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new CaptureFailed({ message: "Use an owned private directory with mode 0700." });
}

export async function readPrivate(file: string, cap: number) {
  let handle;

  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }

  try {
    const info = await handle.stat();

    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.size > cap
    )
      throw new CaptureFailed({
        message: "Invalid mode, owner, type, or size of observation file.",
      });

    const bytes = await handle.readFile();

    if (bytes.length !== info.size)
      throw new CaptureFailed({ message: "Observation file changed while reading." });

    return bytes;
  } finally {
    await handle.close();
  }
}

export async function writeImmutable(directory: string, name: string, bytes: Buffer) {
  const staging = await mkdtemp(join(directory, ".stage-"));
  const file = join(staging, "data");

  try {
    await writeFile(file, bytes, { flag: "wx", mode: 0o600, flush: true });

    try {
      await link(file, join(directory, name));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      const existing = await readPrivate(join(directory, name), bytes.length);

      if (!existing?.equals(bytes))
        throw new CaptureFailed({ message: "Conflicting immutable local evidence." });
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
