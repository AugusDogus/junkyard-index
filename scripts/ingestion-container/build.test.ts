import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";
import {
  buildIngestionContainerBundle,
  CONTAINER_EXTERNAL_PACKAGES,
  MAX_BUNDLE_BYTES,
} from "./build";

test("buildIngestionContainerBundle produces a slim bundle with only the 4 runtime externals", async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "jyi-container-build-"));
  try {
    const built = await buildIngestionContainerBundle(outDir);
    expect(built.totalBytes).toBeGreaterThan(0);
    expect(built.totalBytes).toBeLessThan(MAX_BUNDLE_BYTES);
    expect(fs.existsSync(path.join(built.distDir, "server.js"))).toBe(true);

    const manifest = JSON.parse(
      fs.readFileSync(path.join(outDir, "package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    expect(Object.keys(manifest.dependencies).sort()).toEqual(
      [...CONTAINER_EXTERNAL_PACKAGES].sort(),
    );
    expect(manifest.dependencies.next).toBeUndefined();
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
