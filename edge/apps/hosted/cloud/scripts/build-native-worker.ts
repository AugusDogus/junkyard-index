import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import { makeSourceContext, resolveSource, type WorkerProps } from "alchemy/Cloudflare/Workers";
import { Effect, Option, Schema } from "effect";
import {
  marketingBuild,
  marketingCompatibility,
  workerBuild,
} from "../src/infrastructure/worker-build.ts";
import { readModuleName } from "./native-worker-modules.ts";

const [requestedWorker, output, ...extra] = process.argv.slice(2);

const requested = Schema.decodeUnknownOption(
  Schema.Literals(["Api", "CrawlBudget", "Marketing", "SourcePauseMirror", "VinplusPublisher"]),
)(requestedWorker);

if (Option.isNone(requested) || !output || extra.length)
  throw new Error(
    "Usage: bun run build:native-worker <Api|CrawlBudget|Marketing|SourcePauseMirror|VinplusPublisher> <new module directory>",
  );

const worker = requested.value;

// The pinned Alchemy provider keeps its compatibility resolver internal.
const {
  getCompatibility,
}: {
  getCompatibility: (props: WorkerProps) => { date: string; flags: string[] };
} = await import(
  new URL("./Cloudflare/Workers/Compatibility.ts", import.meta.resolve("alchemy")).href
);

const entrypoints = {
  Api: "api",
  CrawlBudget: "crawl-budget-worker",
  Marketing: "marketing",
  SourcePauseMirror: "source-pause-mirror",
  VinplusPublisher: "vinplus-publisher",
};

const entry = entrypoints[worker];
const vinplus = worker === "VinplusPublisher";

const stacks = {
  Api: "junkyard-index-rewrite",
  CrawlBudget: "junkyard-index-rewrite",
  Marketing: "junkyard-index-rewrite",
  SourcePauseMirror: "junkyard-index-rewrite",
  VinplusPublisher: "junkyard-index-vinplus",
};

const props: WorkerProps = {
  main: new URL("../src/" + entry + ".ts", import.meta.url).href,
  compatibility:
    worker === "Marketing"
      ? marketingCompatibility
      : { date: "2026-09-08", flags: ["nodejs_compat"] },
  build: worker === "Marketing" ? marketingBuild : workerBuild,
};

if (vinplus)
  props.exports = {
    VinplusDaily: { kind: "workflow", make: () => Effect.die("Build-time export") },
  };

// The serving mirror was sealed with the shared site's bundle context.
const compatibility =
  worker === "SourcePauseMirror" ? marketingCompatibility : getCompatibility(props);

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
        stack: {
          name: stacks[worker],
          stage: "parallel",
        },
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
