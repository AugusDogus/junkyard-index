import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyNativeWorker } from "./native-worker-modules.ts";

test("matches the sealed native bundle and rejects extra or changed modules", async () => {
  const root = await mkdtemp(join(tmpdir(), "jyi-native-worker-"));

  try {
    const directory = join(root, "Worker");
    const pinPath = join(root, "expected.json");
    const moduleName = "api.js";
    const contents = "export default {};";
    const sha256 = createHash("sha256").update(contents).digest("hex");

    const manifest = JSON.stringify({
      main: moduleName,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat", "new_module_registry"] },
      nativeBundleHash: sha256,
      modules: [{ path: moduleName, bytes: Buffer.byteLength(contents), sha256 }],
    });

    await mkdir(directory);
    await writeFile(pinPath, manifest);
    await writeFile(join(directory, "manifest.json"), manifest);
    await writeFile(join(directory, moduleName), contents);
    await verifyNativeWorker(pinPath, directory);

    await writeFile(join(directory, moduleName), "export default [];");
    await expect(verifyNativeWorker(pinPath, directory)).rejects.toThrow("Module bytes differ");

    await writeFile(join(directory, moduleName), contents);
    await writeFile(join(directory, "extra.js"), "");
    await expect(verifyNativeWorker(pinPath, directory)).rejects.toThrow(
      "exactly the files listed",
    );
  } finally {
    await rm(root, { recursive: true });
  }
});
