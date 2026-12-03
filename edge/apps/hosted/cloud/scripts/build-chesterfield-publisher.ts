import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import { Effect } from "effect";
import * as Cloudflare from "alchemy/Cloudflare";
import { workerBuild } from "../src/infrastructure/worker-build.ts";

const {
  getCompatibility,
}: {
  getCompatibility: (props: Cloudflare.WorkerProps) => { date: string; flags: string[] };
} = await import(
  new URL("./Cloudflare/Workers/Compatibility.ts", import.meta.resolve("alchemy")).href
);

const output = process.argv[2];

if (!output) throw Error("Pass a new output directory for the Chesterfield publisher modules.");

await mkdir(output);

const id = "ChesterfieldPublisher";
const entry = "chesterfield-publisher";
const main = new URL("../src/" + entry + ".ts", import.meta.url).href;

const props: Cloudflare.WorkerProps = {
  main,
  build: workerBuild,
  compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
  exports: { ChesterfieldDaily: { kind: "workflow", make: () => Effect.die("Build-time export") } },
};

const compatibility = getCompatibility(props);

const context = Cloudflare.makeSourceContext({
  id,
  fqn: id,
  workerName: id,
  props,
  compatibility,
  stack: { name: "junkyard-index-chesterfield", stage: "parallel" },
});

const built = await Effect.runPromise(
  Effect.gen(function* () {
    const source = yield* Cloudflare.resolveSource(props);

    return yield* source.build(context);
  }).pipe(
    Effect.scoped,
    Effect.provideService(Artifacts, makeScopedArtifacts(createArtifactStore(), id)),
    Effect.provide(NodeServices.layer),
  ),
);

const bundle = built.bundle;

if (!bundle) throw Error("The Chesterfield publisher build produced no bundle.");

const dir = join(output, id);

await mkdir(dir);

const expected = new Set([entry + ".js", entry + ".js.map"]);
const modules = [];

for (const file of bundle.files) {
  if (!expected.delete(file.path)) throw Error("Unexpected Chesterfield publisher module name.");
  const bytes = Buffer.from(file.content);
  await writeFile(join(dir, file.path), bytes, { flag: "wx" });
  modules.push({
    name: file.path,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
}

if (expected.size) throw Error("Incomplete Chesterfield publisher bundle.");

console.log(JSON.stringify({ id, compatibility, modules }));
