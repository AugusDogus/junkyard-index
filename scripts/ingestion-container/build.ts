import fs from "node:fs";
import path from "node:path";

export const CONTAINER_EXTERNAL_PACKAGES = [
  "sharp",
  "playwright-core",
  "@hyperbrowser/sdk",
  "undici",
] as const;

export const MAX_BUNDLE_BYTES = 30 * 1024 * 1024;

export async function buildIngestionContainerBundle(
  outDir: string,
  repoRoot = path.resolve(import.meta.dirname, "../.."),
) {
  const distDir = path.join(outDir, "dist");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  const result = await Bun.build({
    entrypoints: [path.join(repoRoot, "scripts/ingestion-container/server.ts")],
    outdir: distDir,
    target: "bun",
    splitting: true,
    external: [...CONTAINER_EXTERNAL_PACKAGES],
  });

  if (!result.success) {
    const messages = result.logs.map((log) => log.message).join("\n");
    throw new Error(`Failed to build ingestion container bundle:\n${messages}`);
  }

  let totalBytes = 0;
  for (const output of result.outputs) {
    totalBytes += output.size;
  }

  if (totalBytes > MAX_BUNDLE_BYTES) {
    throw new Error(
      `Ingestion container bundle exceeded ${MAX_BUNDLE_BYTES} bytes (${totalBytes} bytes).`,
    );
  }

  const dependencies: Record<string, string> = {};
  for (const pkg of CONTAINER_EXTERNAL_PACKAGES) {
    const pkgJsonPath = path.join(repoRoot, "node_modules", pkg, "package.json");
    const meta = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
      version?: string;
    };
    if (!meta.version) {
      throw new Error(`Missing version in ${pkgJsonPath}`);
    }
    dependencies[pkg] = meta.version;
  }

  fs.writeFileSync(
    path.join(outDir, "package.json"),
    `${JSON.stringify(
      {
        name: "ingestion-container-runtime",
        private: true,
        dependencies,
      },
      null,
      2,
    )}\n`,
  );

  return {
    outDir,
    distDir,
    files: result.outputs.length,
    totalBytes,
    dependencies,
  };
}

if (import.meta.main) {
  const targetDir = process.argv[2] ?? "/out";
  const built = await buildIngestionContainerBundle(path.resolve(targetDir));
  console.log(
    `Built ingestion container bundle in ${built.outDir} (${built.files} files, ${(built.totalBytes / 1024 / 1024).toFixed(2)} MB, ${Object.keys(built.dependencies).length} externals)`,
  );
}
