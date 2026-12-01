import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { ConfigProvider, Effect } from "effect";
import { strickerPrebuiltWorker } from "./stricker-prebuilt-worker.ts";

const read = (settings: { STRICKER_PREBUILT_DIR?: string; STRICKER_WORKER_SHA256?: string }) =>
  Effect.runPromise(
    strickerPrebuiltWorker.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(settings))),
      Effect.provide(BunServices.layer),
    ),
  );

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("staged Worker uses exactly the verified UTF-8 bytes and needs both pins", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stricker-worker-"));
  const path = join(dir, "main.js");
  // Include a BOM and non-ASCII text. Normalizing either would change the upload.
  const code = "\uFEFFexport default { fetch() { return new Response('vérifié'); } };\n";
  const bytes = new TextEncoder().encode(code);
  const settings = { STRICKER_PREBUILT_DIR: dir, STRICKER_WORKER_SHA256: sha(bytes) };

  try {
    await writeFile(path, bytes);
    const script = await read(settings);
    expect(script).toBe(code);
    await writeFile(path, "changed after selection");
    expect(sha(new TextEncoder().encode(script))).toBe(settings.STRICKER_WORKER_SHA256);
    await expect(read(settings)).rejects.toThrow("differs from STRICKER_WORKER_SHA256");
    await expect(read({ STRICKER_PREBUILT_DIR: dir })).rejects.toThrow();
    await expect(
      read({ STRICKER_WORKER_SHA256: settings.STRICKER_WORKER_SHA256 }),
    ).rejects.toThrow();
    await expect(read({ ...settings, STRICKER_WORKER_SHA256: "invalid" })).rejects.toThrow(
      "lowercase SHA-256",
    );
    const malformed = Uint8Array.of(0xff);
    await writeFile(path, malformed);
    await expect(read({ ...settings, STRICKER_WORKER_SHA256: sha(malformed) })).rejects.toThrow(
      "valid UTF-8",
    );
    await truncate(path, 64 * 1024 * 1024 + 1);
    await expect(read(settings)).rejects.toThrow("64 MiB");
    await rm(path);
    await symlink("absent.js", path);
    await expect(read(settings)).rejects.toThrow("regular file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
