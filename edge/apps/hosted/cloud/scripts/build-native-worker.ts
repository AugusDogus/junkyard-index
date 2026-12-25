import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import { makeSourceContext, resolveSource, type WorkerProps } from "alchemy/Cloudflare/Workers";
import { Effect, Option, Schema } from "effect";
import * as builds from "../src/infrastructure/worker-build.ts";
import { readModuleName } from "./native-worker-modules.ts";

const [requestedWorker, output, ...extra] = process.argv.slice(2);

const requested = Schema.decodeUnknownOption(
  Schema.Literals([
    "Account",
    "Api",
    "CrawlBudget",
    "CrawlEvidence",
    "Crawler",
    "Dashboard",
    "HollanderParser",
    "Marketing",
    "SourcePauseMirror",
    "VinplusPublisher",
  ]),
)(requestedWorker);

if (Option.isNone(requested) || !output || extra.length)
  throw new Error(
    "Usage: bun run build:native-worker <Account|Api|CrawlBudget|CrawlEvidence|Crawler|Dashboard|HollanderParser|Marketing|SourcePauseMirror|VinplusPublisher> <new module directory>",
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

type WorkerBuild = {
  entry: string;
  main?: string;
  build?: WorkerProps["build"];
  compatibility?: WorkerProps["compatibility"];
  workflows?: readonly string[];
  stack?: string;
  stage?: string;
};

const definitions = {
  Account: {
    entry: "account",
    build: builds.accountBuild,
    compatibility: builds.marketingCompatibility,
  },
  Api: { entry: "api", build: builds.apiBuild },
  CrawlBudget: { entry: "crawl-budget-worker" },
  CrawlEvidence: { entry: "crawl-evidence" },
  Crawler: { entry: "crawler-worker", workflows: ["BristolCrawl", "BristolDaily"] },
  Dashboard: {
    entry: "dashboard",
    main: "dashboard-dashboard.js",
    build: builds.dashboardBuild,
    compatibility: builds.marketingCompatibility,
  },
  HollanderParser: {
    entry: "hollander-worker",
    compatibility: { date: "2026-09-18" },
    workflows: ["HollanderDaily"],
    stage: "hollander-daily",
  },
  Marketing: {
    entry: "marketing",
    build: builds.marketingBuild,
    compatibility: builds.marketingCompatibility,
  },
  SourcePauseMirror: { entry: "source-pause-mirror" },
  VinplusPublisher: {
    entry: "vinplus-publisher",
    workflows: ["VinplusDaily"],
    stack: "junkyard-index-vinplus",
  },
} satisfies Record<string, WorkerBuild>;

const definition: WorkerBuild = definitions[worker];

if ("build" in definition && !definition.build)
  throw new Error("The pinned checkout does not define the build for " + worker + ".");

const props: WorkerProps = {
  main: new URL("../src/" + definition.entry + ".ts", import.meta.url).href,
  compatibility: definition.compatibility ?? { date: "2026-09-08", flags: ["nodejs_compat"] },
  build: definition.build ?? builds.workerBuild,
};

if (definition.workflows)
  props.exports = Object.fromEntries(
    definition.workflows.map((workflow) => [
      workflow,
      { kind: "workflow", make: () => Effect.die("Build-time export") },
    ]),
  );

// The serving mirror was sealed with the shared site's bundle context.
const compatibility =
  worker === "SourcePauseMirror" ? builds.marketingCompatibility : getCompatibility(props);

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
          name: definition.stack ?? "junkyard-index-rewrite",
          stage: definition.stage ?? "parallel",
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

const main = definition.main ?? definition.entry + ".js";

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
