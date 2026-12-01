import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { inMemoryState } from "alchemy";
import { layerNonInteractive } from "alchemy/Interaction";
import { AlchemyContext } from "alchemy/AlchemyContext";
import {
  ArtifactStore,
  Artifacts,
  createArtifactStore,
  makeScopedArtifacts,
} from "alchemy/Artifacts";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Output from "alchemy/Output";
import { evalStack } from "alchemy/Stack";
import { Effect } from "effect";
import { spyOn } from "bun:test";
import { checkStrickerWorkerd } from "./check-stricker-workerd.ts";
import stack from "../alchemy.run.ts";
import { strickerWorkflowName } from "../src/stricker-canary-contract.ts";

// Alchemy exposes the bundle builder but keeps its upload-compatibility resolver internal.
// Resolve that implementation from the pinned package to keep workerd on the upload flags.
const {
  getCompatibility,
}: { getCompatibility: (props: Cloudflare.WorkerProps) => { date: string; flags: string[] } } =
  await import(
    new URL("./Cloudflare/Workers/Compatibility.ts", import.meta.resolve("alchemy")).href
  );

const stage = "stricker-canary";
const scratch = await mkdtemp(join(tmpdir(), "stricker-stage-"));
const state = { dotAlchemy: scratch, dev: false, adopt: false };
const workerId = "StrickerCanary";
const workflowId = "StrickerCanaryRun";
const slotId = "StrickerSlot";

const check = evalStack(
  stack,
  (compiled) =>
    Effect.gen(function* () {
      assert.equal(compiled.stage, stage);
      assert.deepEqual(
        Object.fromEntries(Object.entries(compiled.resources).map(([id, r]) => [id, r.Type])),
        {
          StrickerCanary: "Cloudflare.Worker",
          StrickerCanaryRun: "Cloudflare.Workflow",
          StrickerImage: "Cloudflare.Container",
          StrickerImageContext: "Command.Build",
        },
      );
      assert.deepEqual(Object.keys(compiled.actions), []);
      const worker = compiled.resources[workerId];
      const workflow = compiled.resources[workflowId];
      const image = compiled.resources.StrickerImage;
      const build = compiled.resources.StrickerImageContext;
      assert.ok(worker && workflow && image && build);
      const props: Cloudflare.WorkerProps = worker.Props;
      assert.equal(props.workersDev, false);
      assert.deepEqual(props.env, {});
      assert.equal(props.domain, undefined);
      assert.equal(props.routes, undefined);
      assert.equal(props.crons, undefined);
      assert.deepEqual(
        Object.entries(props.exports ?? {})
          .map(([id, value]) => [id, value.kind])
          .sort(),
        [
          [workflowId, "workflow"],
          [slotId, "durableObject"],
          ["default", undefined],
        ],
      );
      assert.equal(workflow.Props.workflowName, strickerWorkflowName);
      assert.equal(workflow.Props.className, workflowId);
      assert.equal(workflow.Props.schedules, undefined);

      const sources = {
        StrickerCanary: {
          workerName: "synthetic-private-worker",
          durableObjectNamespaces: { StrickerSlot: "synthetic-namespace" },
        },
        StrickerImage: { hash: { image: "synthetic-image-hash" }, dev: undefined },
        StrickerImageContext: { outdir: "synthetic-image-context" },
      };

      assert.equal(yield* Output.evaluate(image.Props.context, sources), "synthetic-image-context");
      assert.equal(image.Props.instanceType, "basic");
      assert.equal(image.Props.instances, 0);
      assert.equal(image.Props.maxInstances, 1);
      assert.deepEqual(build.Props, {
        cwd: "../../..",
        command: "cd packages/crawlers && bash canary/build.sh",
        outdir: "packages/crawlers/dist/stricker-canary",
      });
      const bindings = yield* Output.evaluate(compiled.bindings, sources);

      // The namespace lookup and hosted class each register the same DO on this Worker.
      const registration = {
        sid: slotId,
        data: {
          bindings: [
            {
              type: "durable_object_namespace",
              name: slotId,
              className: slotId,
              scriptName: undefined,
              transferredFrom: undefined,
            },
          ],
        },
      };

      assert.deepEqual(bindings, {
        StrickerCanaryRun: [{ sid: workerId, data: { scriptName: "synthetic-private-worker" } }],
        StrickerCanary: [
          {
            sid: workflowId,
            data: {
              bindings: [
                {
                  type: "workflow",
                  name: workflowId,
                  workflowName: strickerWorkflowName,
                  className: workflowId,
                },
              ],
            },
          },
          registration,
          registration,
          {
            sid: "StrickerImage",
            data: {
              containers: [{ className: slotId, dev: undefined, hash: "synthetic-image-hash" }],
            },
          },
        ],
        StrickerImage: [
          { sid: slotId, data: { durableObjects: { namespaceId: "synthetic-namespace" } } },
        ],
      });

      const compatibility = getCompatibility(props);
      assert.ok(
        !compatibility.flags.includes("nodejs_compat"),
        "Cloudflare defaults nodejs_compat on for this Worker date.",
      );

      const context = Cloudflare.makeSourceContext({
        id: workerId,
        fqn: worker.FQN,
        workerName: workerId,
        props,
        compatibility,
        stack: compiled,
        dotAlchemy: scratch,
      });

      const source = yield* Cloudflare.resolveSource(props);
      const output = yield* source.build(context);
      assert.ok(output.bundle);
      const js = output.bundle.files.filter((f) => !f.path.endsWith(".map"));
      assert.equal(js.length, 1);
      const main = js[0];
      assert.ok(main && main.path.endsWith(".js"));
      yield* Effect.promise(() => writeFile(join(scratch, "canary.js"), main.content));

      return { compatibility, bytes: Buffer.byteLength(main.content), hash: main.hash };
    }),
  { stage },
).pipe(
  Effect.provideService(Artifacts, makeScopedArtifacts(createArtifactStore(), workerId)),
  Effect.provideService(ArtifactStore, createArtifactStore()),
  Effect.provideService(AlchemyContext, state),
  Effect.provide(layerNonInteractive()),
  Effect.provide(inMemoryState()),
  Effect.provide(BunServices.layer),
);

const rejectNetwork = () => assert.fail("The canary synthesis attempted network access.");

const noTransport = spyOn(globalThis, "fetch").mockImplementation(
  Object.assign(rejectNetwork, { preconnect: rejectNetwork }),
);

try {
  const { compatibility, bytes, hash } = await Effect.runPromise(check);

  await checkStrickerWorkerd(scratch, compatibility);
  console.log(
    JSON.stringify({
      stage,
      resources: 4,
      durableObjects: 1,
      workflows: 1,
      http404s: 3,
      bytes,
      hash,
    }),
  );
} finally {
  noTransport.mockRestore();
  await rm(scratch, { recursive: true, force: true });
}
