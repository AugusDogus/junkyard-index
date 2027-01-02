import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "../..");
const entrypoint = resolve(repoRoot, "scripts/ingestion-http-worker/worker.ts");
const outFile = resolve(
  repoRoot,
  "edge/apps/hosted/cloud/dist/ingestion-http-runner.js",
);

const CONTAINER_ONLY_MODULE_RE =
  /(?:^|\/)(?:sharp|playwright-core|@hyperbrowser\/sdk|@libsql\/client(?:\/web)?|@upstash\/redis|undici|undici-dispatcher|lib\/db|hollanderstores-(?:durable|provider|observation|client|native-checkpoint)|urgiis-(?:ordinary|client|connector|history|run)|allied-connector|six03-connector|northwest-connector|citymotors-connector|michigantruck-connector|bigd-connector|ddauto-connector|vanderhaags-(?:connector|history)|upullrparts-connector|pyp-connector|row52-(?:capture|yard-exclusion|connector|checkpoint)|autorecycler-connector|pullapart-(?:connector|enrichment-cache)|upullit-davie-connector|gopullit-connector|pullnsave-(?:connector|yard-directory)|crawl-browser-observer|kernel-yard-reader|ordinary-browser-observation)(?:\.[cm]?[jt]s)?$/;

const FORBIDDEN_SUBSTRINGS = [
  "playwright-core",
  "@hyperbrowser/sdk",
  "@libsql/client",
  "@upstash/redis",
  "undici-dispatcher",
  "node:child_process",
  "node:net",
] as const;

mkdirSync(dirname(outFile), { recursive: true });

const result = await Bun.build({
  entrypoints: [entrypoint],
  outdir: dirname(outFile),
  naming: "ingestion-http-runner.js",
  target: "node",
  format: "esm",
  minify: true,
  external: ["node:*", "cloudflare:*"],
  plugins: [
    {
      name: "container-only-stub",
      setup(build) {
        build.onResolve({ filter: CONTAINER_ONLY_MODULE_RE }, (args) => ({
          path: args.path,
          namespace: "container-only-stub",
        }));
        build.onLoad(
          { filter: /.*/, namespace: "container-only-stub" },
          (args) => ({
            contents:
              args.path === "undici"
                ? `export const fetch = globalThis.fetch.bind(globalThis); export default { fetch };`
                : `export default undefined; export const __containerOnly = ${JSON.stringify(args.path)};`,
            loader: "js",
          }),
        );
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

const bundleBytes = new Uint8Array(await Bun.file(outFile).arrayBuffer());
const bundleText = new TextDecoder().decode(bundleBytes);
const gzipBytes = Bun.gzipSync(bundleBytes);

for (const forbidden of FORBIDDEN_SUBSTRINGS) {
  if (bundleText.includes(forbidden)) {
    throw new Error(
      `IngestionHttpRunner bundle contains forbidden module reference: ${forbidden}`,
    );
  }
}

console.log(
  `Built ${outFile} (${Math.round(bundleBytes.length / 1024)} KB raw, ${Math.round(gzipBytes.length / 1024)} KB gzip)`,
);
