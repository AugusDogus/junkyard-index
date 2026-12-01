import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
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
import { ConfigProvider, Effect } from "effect";
import { StrickerWorkerSource } from "../src/stricker-prebuilt-worker.ts";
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

const syntheticImageDigest = "sha256:" + "a".repeat(64);

type WorkerInput = { kind: "source" } | { kind: "missing" } | { kind: "staged"; sha256: string };

const canaryAccount = "2eb48085dd191ee2016d4a0d28498a68";

const check = (input: WorkerInput, accountId = canaryAccount, stateDirectory = scratch) =>
  evalStack(
    (input.kind === "source"
      ? stack.pipe(Effect.provideService(StrickerWorkerSource, "build-on-boat"))
      : stack
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            STRICKER_ALCHEMY_DIR: stateDirectory,
            CLOUDFLARE_ACCOUNT_ID: accountId,
            CLOUDFLARE_API_TOKEN: "synthetic-offline-token",
            STRICKER_PREBUILT_DIR: input.kind === "staged" ? scratch : undefined,
            STRICKER_WORKER_SHA256: input.kind === "staged" ? input.sha256 : undefined,
          }),
        ),
      ),
    ),
    (compiled) =>
      Effect.gen(function* () {
        assert.equal(compiled.stage, stage);
        assert.deepEqual(
          Object.fromEntries(Object.entries(compiled.resources).map(([id, r]) => [id, r.Type])),
          {
            StrickerCanary: "Cloudflare.Worker",
            StrickerCanaryRun: "Cloudflare.Workflow",
            StrickerImage: "Cloudflare.Container",
          },
        );
        assert.deepEqual(Object.keys(compiled.actions), []);
        const worker = compiled.resources[workerId];
        const workflow = compiled.resources[workflowId];
        const image = compiled.resources.StrickerImage;
        assert.ok(worker && workflow && image);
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
        };

        assert.equal(
          image.Props.image,
          "registry.cloudflare.com/2eb48085dd191ee2016d4a0d28498a68/junkyard-index-stricker-canary@" +
            syntheticImageDigest,
        );
        assert.equal(image.Props.context, undefined);
        assert.equal(image.Props.instanceType, "basic");
        assert.equal(image.Props.instances, 0);
        assert.equal(image.Props.maxInstances, 1);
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

        if (input.kind === "staged") {
          assert.ok(props.script && props.script.length > 0);
          assert.equal(props.build, undefined);
          assert.equal(props.main, undefined);
        }

        const source = yield* Cloudflare.resolveSource(props);
        const output = yield* source.build(context);
        assert.ok(output.bundle);
        const js = output.bundle.files.filter((f) => !f.path.endsWith(".map"));
        assert.equal(js.length, 1);
        const main = js[0];
        assert.ok(main && main.path.endsWith(".js"));
        assert.doesNotMatch(
          Buffer.from(main.content).toString("utf8"),
          /STRICKER_PREBUILT_DIR|STRICKER_WORKER_SHA256|STRICKER_IMAGE_DIGEST|synthetic-offline-token/,
        );

        if (input.kind === "staged") {
          assert.equal(main.path, "main.js");
          assert.equal(main.hash, input.sha256);
          assert.equal(output.bundle.hash, input.sha256);
        }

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

const previousDigest = process.env.STRICKER_IMAGE_DIGEST;

process.env.STRICKER_IMAGE_DIGEST = syntheticImageDigest;

try {
  const args = process.argv.slice(2);
  assert.ok(
    args.length === 0 || (args.length === 2 && args[0] === "--emit-worker" && args[1]),
    "Usage: bun scripts/check-stricker-stage.ts [--emit-worker EXISTING_DIRECTORY]",
  );
  await assert.rejects(
    Effect.runPromise(check({ kind: "source" }, canaryAccount, join(scratch, "wrong-state"))),
    /isolated Stricker release state directory/,
  );
  await assert.rejects(
    Effect.runPromise(check({ kind: "source" }, "0".repeat(32))),
    /Unexpected Cloudflare account for the Stricker canary/,
  );
  await assert.rejects(Effect.runPromise(check({ kind: "missing" })), /STRICKER_PREBUILT_DIR/);
  const built = await Effect.runPromise(check({ kind: "source" }));
  await copyFile(join(scratch, "canary.js"), join(scratch, "main.js"), constants.COPYFILE_EXCL);

  const { compatibility, bytes, hash } = await Effect.runPromise(
    check({ kind: "staged", sha256: built.hash }),
  );

  assert.deepEqual({ compatibility, bytes, hash }, built);

  await checkStrickerWorkerd(scratch, compatibility);

  if (args[1])
    await copyFile(join(scratch, "main.js"), join(args[1], "main.js"), constants.COPYFILE_EXCL);
  console.log(
    JSON.stringify({
      stage,
      resources: 3,
      durableObjects: 1,
      workflows: 1,
      http404s: 3,
      bytes,
      hash,
    }),
  );
} finally {
  if (previousDigest === undefined) delete process.env.STRICKER_IMAGE_DIGEST;
  else process.env.STRICKER_IMAGE_DIGEST = previousDigest;
  noTransport.mockRestore();
  await rm(scratch, { recursive: true, force: true });
}
