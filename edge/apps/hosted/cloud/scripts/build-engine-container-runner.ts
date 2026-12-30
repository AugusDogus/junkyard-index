import fs from "node:fs";
import path from "node:path";

const DEFAULT_OUT_FILE = path.resolve(import.meta.dirname, "../dist/engine-container-runner.js");
const ENTRYPOINT = path.resolve(import.meta.dirname, "../src/ingestion/container-engine-runner.ts");
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;

export interface EngineContainerRunnerBuildResult {
  readonly outFile: string;
  readonly bytes: number;
}

export async function buildEngineContainerRunner(
  outFile = DEFAULT_OUT_FILE,
): Promise<EngineContainerRunnerBuildResult> {
  const resolvedOutFile = path.resolve(outFile);
  const outDir = path.dirname(resolvedOutFile);
  const outName = path.basename(resolvedOutFile);

  fs.mkdirSync(outDir, { recursive: true });

  const result = await Bun.build({
    entrypoints: [ENTRYPOINT],
    outdir: outDir,
    naming: outName,
    target: "bun",
    format: "esm",
    splitting: false,
  });

  if (!result.success) {
    const messages = result.logs.map((log) => log.message).join("\n");
    throw new Error(`Failed to build container engine runner bundle:\n${messages}`);
  }

  const artifact = result.outputs[0];

  if (artifact === undefined || !fs.existsSync(resolvedOutFile)) {
    throw new Error(`Container engine runner build produced no output at ${resolvedOutFile}.`);
  }

  const stats = fs.statSync(resolvedOutFile);

  if (stats.size > MAX_BUNDLE_BYTES) {
    throw new Error(
      `Container engine runner bundle exceeded ${MAX_BUNDLE_BYTES} bytes (${stats.size} bytes).`,
    );
  }

  return {
    outFile: resolvedOutFile,
    bytes: stats.size,
  };
}

if (import.meta.main) {
  const targetFile = process.argv[2] ?? DEFAULT_OUT_FILE;
  const built = await buildEngineContainerRunner(targetFile);

  console.log(
    `Built container engine runner bundle at ${built.outFile} (${(built.bytes / 1024 / 1024).toFixed(2)} MiB)`,
  );
}
