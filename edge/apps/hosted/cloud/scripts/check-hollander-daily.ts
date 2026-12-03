import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { spyOn } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { inMemoryState } from "alchemy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import {
  ArtifactStore,
  Artifacts,
  createArtifactStore,
  makeScopedArtifacts,
} from "alchemy/Artifacts";
import * as Cloudflare from "alchemy/Cloudflare";
import { layerNonInteractive } from "alchemy/Interaction";
import * as Output from "alchemy/Output";
import { evalStack } from "alchemy/Stack";
import { ConfigProvider, Effect } from "effect";
import stack from "../alchemy.run.ts";
import { checkHollanderWorkerd } from "./check-hollander-workerd.ts";

const outputDirectory = process.argv[2];

if (process.argv.length > 3) throw Error("Pass at most one new artifact output directory.");

const stage = "hollander-daily";
const workerId = "HollanderParser";
const workflowId = "HollanderDaily";
const slotId = "HollanderCardSlot";
const imageId = "HollanderCardImage";
const scratch = await mkdtemp(join(tmpdir(), "hollander-stage-"));
const imageDigest = "sha256:" + "a".repeat(64);
const bucketName = "offline-parallel-receipts";
const hyperdriveId = "db".repeat(16);

function resource<Attributes extends object>(fqn: string, resourceType: string, attr: Attributes) {
  return {
    status: "created" as const,
    fqn,
    logicalId: fqn,
    resourceType,
    attr,
    namespace: undefined,
    providerVersion: 1,
    instanceId: "offline-" + fqn,
    props: {},
    downstream: [],
    bindings: [],
  };
}

const stored = inMemoryState({
  "junkyard-index-rewrite": {
    parallel: {
      CrawlReceipts: resource("CrawlReceipts", "Cloudflare.R2.Bucket", {
        bucketName,
        jurisdiction: "default",
      }),
      DatabaseConnection: resource("DatabaseConnection", "Cloudflare.Hyperdrive", {
        hyperdriveId,
        origin: {
          scheme: "postgres",
          host: "offline.invalid",
          user: "offline",
          password: "offline",
          database: "offline",
        },
      }),
    },
  },
});

// Use the same internal compatibility resolver used by the pinned Worker provider.
const {
  getCompatibility,
}: {
  getCompatibility: (props: Cloudflare.WorkerProps) => { date: string; flags: string[] };
} = await import(
  new URL("./Cloudflare/Workers/Compatibility.ts", import.meta.resolve("alchemy")).href
);

const check = evalStack(
  stack.pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          CLOUDFLARE_ACCOUNT_ID: "2eb48085dd191ee2016d4a0d28498a68",
          CLOUDFLARE_API_TOKEN: "offline-hollander-token",
        }),
      ),
    ),
  ),
  (compiled) =>
    Effect.gen(function* () {
      assert.equal(compiled.stage, stage);
      assert.deepEqual(
        Object.fromEntries(Object.entries(compiled.resources).map(([name, r]) => [name, r.Type])),
        {
          HollanderParser: "Cloudflare.Worker",
          HollanderDaily: "Cloudflare.Workflow",
          HollanderCardImage: "Cloudflare.Container",
        },
      );
      assert.deepEqual(Object.keys(compiled.actions), []);
      const worker = compiled.resources[workerId];
      const workflow = compiled.resources[workflowId];
      const image = compiled.resources[imageId];
      assert.ok(worker && workflow && image);
      const props: Cloudflare.WorkerProps = worker.Props;
      assert.equal(props.workersDev, false);
      assert.equal(props.routes, undefined);
      assert.equal(props.domain, undefined);
      assert.equal(props.crons, undefined);
      assert.deepEqual(props.env, {});
      assert.deepEqual(
        Object.entries(props.exports ?? {})
          .map(([name, exp]) => [name, exp.kind])
          .sort(),
        [
          [slotId, "durableObject"],
          [workflowId, "workflow"],
          ["default", undefined],
        ],
      );
      assert.equal(workflow.Props.workflowName, "junkyard-index-hollander-daily");
      assert.equal(workflow.Props.className, workflowId);
      assert.equal(workflow.Props.schedules, undefined);
      assert.equal(
        image.Props.image,
        "registry.cloudflare.com/2eb48085dd191ee2016d4a0d28498a68/junkyard-index-hollander-card@" +
          imageDigest,
      );
      assert.equal(image.Props.context, undefined);
      assert.equal(image.Props.instanceType, "basic");
      assert.equal(image.Props.instances, 0);
      assert.equal(image.Props.maxInstances, 1);

      const sources = {
        [workerId]: {
          workerName: "offline-private-worker",
          durableObjectNamespaces: { [slotId]: "offline-namespace" },
        },
        [imageId]: { hash: { image: "offline-hash" }, dev: undefined },
      };

      const bindings = yield* Output.evaluate(compiled.bindings, sources).pipe(
        Effect.provide(stored),
      );

      assert.deepEqual(Object.keys(bindings).sort(), [workflowId, workerId, imageId].sort());
      assert.deepEqual(bindings[workflowId], [
        { sid: workerId, data: { scriptName: "offline-private-worker" } },
      ]);
      assert.deepEqual(bindings[imageId], [
        { sid: slotId, data: { durableObjects: { namespaceId: "offline-namespace" } } },
      ]);
      const hosted = bindings[workerId] ?? [];
      assert.deepEqual(
        hosted.map((entry) => entry.sid).sort(),
        [
          "CrawlReceipts",
          "CrawlReceipts",
          "DatabaseConnection",
          workflowId,
          imageId,
          slotId,
          slotId,
        ].sort(),
      );

      for (const entry of hosted) {
        switch (entry.sid) {
          case "CrawlReceipts":
            assert.deepEqual(entry.data.bindings, [
              { type: "r2_bucket", name: "CrawlReceipts", bucketName, jurisdiction: undefined },
            ]);
            break;
          case "DatabaseConnection":
            assert.deepEqual(entry.data.bindings, [
              { type: "hyperdrive", name: "DatabaseConnection", id: hyperdriveId },
            ]);
            break;
          case workflowId:
            assert.deepEqual(entry.data.bindings, [
              {
                type: "workflow",
                name: workflowId,
                workflowName: "junkyard-index-hollander-daily",
                className: workflowId,
              },
            ]);
            break;
          case slotId:
            assert.deepEqual(entry.data.bindings, [
              {
                type: "durable_object_namespace",
                name: slotId,
                className: slotId,
                scriptName: undefined,
                transferredFrom: undefined,
              },
            ]);
            break;
          case imageId:
            assert.deepEqual(entry.data.containers, [
              { className: slotId, hash: "offline-hash", dev: undefined },
            ]);
            break;
        }
      }

      const compatibility = getCompatibility(props);
      assert.ok(
        !compatibility.flags.includes("nodejs_compat"),
        "Node compatibility is already enabled for the Hollander Worker upload date.",
      );
      const source = yield* Cloudflare.resolveSource(props);

      const context = Cloudflare.makeSourceContext({
        id: workerId,
        fqn: worker.FQN,
        workerName: workerId,
        props,
        compatibility,
        stack: compiled,
        dotAlchemy: scratch,
      });

      const output = yield* source.build(context);
      assert.ok(output.bundle);

      if (outputDirectory) {
        yield* Effect.promise(() => mkdir(outputDirectory, { mode: 0o700 }));

        for (const entry of output.bundle.files) {
          assert.match(entry.path, /^hollander-worker\.js(?:\.map)?$/);

          yield* Effect.promise(() =>
            writeFile(join(outputDirectory, entry.path), entry.content, {
              flag: "wx",
              mode: 0o600,
            }),
          );
        }
      }

      const code = output.bundle.files.filter((entry) => !entry.path.endsWith(".map"));
      assert.equal(code.length, 1);
      const main = code[0];
      assert.ok(main && main.path.endsWith(".js"));
      const text = Buffer.from(main.content).toString("utf8");
      assert.doesNotMatch(
        text,
        /HOLLANDER_CARD_IMAGE_DIGEST|offline-hollander-token|offline-parallel-receipts/,
      );
      const bytes = Buffer.byteLength(text);
      const gzipBytes = gzipSync(text).length;
      assert.ok(bytes <= 64 * 1024 * 1024);
      assert.ok(gzipBytes <= 10 * 1024 * 1024);
      yield* Effect.promise(() => writeFile(join(scratch, "daily.js"), main.content));

      return { compatibility, bytes, gzipBytes, sha256: main.hash };
    }),
  { stage },
).pipe(
  Effect.provideService(Artifacts, makeScopedArtifacts(createArtifactStore(), workerId)),
  Effect.provideService(ArtifactStore, createArtifactStore()),
  Effect.provideService(AlchemyContext, { dotAlchemy: scratch, dev: false, adopt: false }),
  Effect.provide(layerNonInteractive()),
  Effect.provide(stored),
  Effect.provide(BunServices.layer),
);

const forbid = () => assert.fail("Hollander stage synthesis attempted network access.");

const noTransport = spyOn(globalThis, "fetch").mockImplementation(
  Object.assign(forbid, { preconnect: forbid }),
);

const previous = process.env.HOLLANDER_CARD_IMAGE_DIGEST;

process.env.HOLLANDER_CARD_IMAGE_DIGEST = imageDigest;

try {
  const { compatibility, ...bundle } = await Effect.runPromise(check);
  await checkHollanderWorkerd(scratch, compatibility);
  console.log(
    JSON.stringify({
      stage,
      resources: 3,
      actions: 0,
      workflows: 1,
      durableObjects: 1,
      http404s: 3,
      ...bundle,
    }),
  );
} finally {
  if (previous === undefined) delete process.env.HOLLANDER_CARD_IMAGE_DIGEST;
  else process.env.HOLLANDER_CARD_IMAGE_DIGEST = previous;
  noTransport.mockRestore();
  await rm(scratch, { recursive: true, force: true });
}
