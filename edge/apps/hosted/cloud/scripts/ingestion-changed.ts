import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "../../../../..");

const entrypoints = [
  "edge/apps/hosted/cloud/alchemy.ingestion.ts",
  "edge/apps/hosted/cloud/scripts/build-engine-container-runner.ts",
  "edge/apps/hosted/cloud/src/ingestion/container-engine-runner.ts",
  "scripts/ingestion-container/build.ts",
  "scripts/ingestion-container/server.ts",
  "scripts/ingestion-http-worker/build.ts",
  "scripts/ingestion-http-worker/worker.ts",
];

// Inputs the crawler deploy reads without importing them.
const buildInputs = [
  /^(package\.json|bun\.lock|tsconfig\.json)$/u,
  /^edge\/(package\.json|bun\.lock|tsconfig\.json|patches\/.*)$/u,
  /^edge\/(apps\/hosted\/cloud|packages\/[\w-]+)\/package\.json$/u,
  /^edge\/apps\/hosted\/cloud\/scripts\/(ci-deploy|ingestion-changed|ingestion-drain|ingestion-smoke)\.ts$/u,
  /^scripts\/ingestion-container\/Dockerfile(\.dockerignore)?$/u,
  /^\.github\/workflows\/deploy\.yml$/u,
];

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

/** Repository files the crawler container and Workers bundle, lazy imports included. */
export async function crawlerFiles(root = repoRoot): Promise<ReadonlySet<string>> {
  const files = new Set<string>();
  const queue = [...entrypoints];

  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (files.has(file)) continue;
    files.add(file);

    if (!/\.[cm]?[jt]sx?$/u.test(file)) continue;
    const path = resolve(root, file);
    const transpiler = file.endsWith("x") ? transpilers.tsx : transpilers.ts;

    for (const { path: specifier } of transpiler.scanImports(await Bun.file(path).text())) {
      if (/^(node|bun|cloudflare):/u.test(specifier)) continue;
      const target = realpathSync(Bun.resolveSync(specifier, dirname(path)));

      if (target.startsWith(`${root}/`) && !target.includes("/node_modules/"))
        queue.push(target.slice(root.length + 1));
    }
  }

  return files;
}

/** Paths changed between two commits, or null when `base` is unknown here. */
export function changedPaths(base: string, head: string, cwd = repoRoot): readonly string[] | null {
  if (!/^[0-9a-f]{40}$/u.test(base)) return null;

  const diff = Bun.spawnSync(["git", "diff", "--name-only", "--no-renames", "-z", base, head], {
    cwd,
  });

  return diff.success ? diff.stdout.toString().split("\0").filter(Boolean) : null;
}

export function needsIngestionDeploy(
  changed: readonly string[] | null,
  bundled: ReadonlySet<string>,
) {
  return (
    changed === null ||
    changed.some((path) => bundled.has(path) || buildInputs.some((input) => input.test(path)))
  );
}

if (import.meta.main) {
  const changed = changedPaths(process.argv[2] ?? "", "HEAD");
  console.log(needsIngestionDeploy(changed, await crawlerFiles()));
}
