import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import { makeSourceContext, resolveSource, type WorkerProps } from "alchemy/Cloudflare/Workers";
import { Effect } from "effect";
import {
  marketingBuild,
  marketingCompatibility,
  workerBuild,
} from "../src/infrastructure/worker-build.ts";
import { readModuleName } from "./native-worker-modules.ts";

const [worker, output, ...extra] = process.argv.slice(2);

if ((worker !== "Api" && worker !== "Marketing") || !output || extra.length)
  throw new Error("Usage: bun run build:native-worker <Api|Marketing> <new module directory>");

// The pinned Alchemy provider keeps its compatibility resolver internal.
const {
  getCompatibility,
}: {
  getCompatibility: (props: WorkerProps) => { date: string; flags: string[] };
} = await import(
  new URL("./Cloudflare/Workers/Compatibility.ts", import.meta.resolve("alchemy")).href
);

const entry = worker === "Api" ? "api" : "marketing";

const props = {
  main: new URL("../src/" + entry + ".ts", import.meta.url).href,
  compatibility:
    worker === "Api" ? { date: "2026-09-08", flags: ["nodejs_compat"] } : marketingCompatibility,
  build: worker === "Api" ? workerBuild : marketingBuild,
};

const compatibility = getCompatibility(props);

const bundle = await Effect.runPromise(
  Effect.gen(function* () {
    const source = yield* resolveSource(props);

    const result = yield* source.build(
      makeSourceContext({
        id: worker,
        fqn: worker,
        workerName: worker,
        props,
        compatibility,
        stack: { name: "junkyard-index-rewrite", stage: "parallel" },
      }),
    );

    return result.bundle;
  }).pipe(
    Effect.scoped,
    Effect.provideService(Artifacts, makeScopedArtifacts(createArtifactStore(), worker)),
    Effect.provide(NodeServices.layer),
  ),
);

const main = entry + ".js";

if (!bundle || !bundle.files.some(({ path }) => path === main))
  throw new Error("Alchemy built no entry module for " + worker + ".");

await mkdir(output);

const modules = [];

for (const file of bundle.files) {
  const path = readModuleName(file.path);
  const bytes = Buffer.from(file.content);
  await writeFile(join(output, path), bytes, { flag: "wx" });
  modules.push({
    path,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
}

await writeFile(
  join(output, "manifest.json"),
  JSON.stringify({ compatibility, nativeBundleHash: bundle.hash, main, modules }, null, 2) + "\n",
  { flag: "wx" },
);
