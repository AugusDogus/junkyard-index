import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Output from "alchemy/Output";
import {
  Artifacts,
  makeScopedArtifacts,
  ArtifactStore,
  createArtifactStore,
} from "alchemy/Artifacts";
import { unpackEnvValue } from "alchemy/RuntimeContext";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { layerNonInteractive } from "alchemy/Interaction";
import { evalStack } from "alchemy/Stack";
import { ConfigProvider, Effect, Redacted, Schema } from "effect";
import CrawlerLive, { Crawler } from "../src/crawler-worker.ts";
import { scheduledRun } from "../src/provider-links/schedule.ts";

const dir = await mkdtemp(join(tmpdir(), "provider-links-plan-"));

const stack = Alchemy.Stack(
  "provider-link-schedule",
  { providers: Cloudflare.providers(), state: Alchemy.inMemoryState() },
  Crawler.pipe(Effect.provide(CrawlerLive), Effect.asVoid),
);

const CronBindings = Schema.Array(
  Schema.Struct({ data: Schema.Struct({ crons: Schema.optional(Schema.Array(Schema.String)) }) }),
);

try {
  for (const mode of ["disabled", "overlap", "owner"]) {
    await Effect.runPromise(
      evalStack(
        stack.pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnvRecord({
                PROVIDER_LINK_MONITOR_MODE: mode,
                PG_ORIGIN_HOST: "db.invalid",
                PG_ORIGIN_DATABASE: "test",
                PG_ORIGIN_USER: "test",
                PG_ORIGIN_PASSWORD: "fixture",
                CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
                CLOUDFLARE_API_TOKEN: "offline-fixture",
              }),
            ),
          ),
        ),
        (compiled) =>
          Effect.gen(function* () {
            const worker = compiled.resources.Crawler;
            const wf = compiled.resources.ProviderLinkDaily;
            assert.ok(worker && wf);
            assert.equal(wf.Type, "Cloudflare.Workflow");
            assert.equal(wf.Props.className, "ProviderLinkDaily");
            const props: Cloudflare.WorkerProps = worker.Props;
            assert.equal(props.exports?.ProviderLinkDaily?.kind, "workflow");

            const encodedMode = yield* Output.evaluate(props.env?.PROVIDER_LINK_MONITOR_MODE, {});

            const packed = Redacted.isRedacted(encodedMode)
              ? Redacted.value(encodedMode)
              : encodedMode;

            const runtimeMode = unpackEnvValue<unknown>(
              Schema.decodeUnknownSync(Schema.String)(packed),
            );

            assert.equal(
              Redacted.isRedacted(runtimeMode) ? Redacted.value(runtimeMode) : runtimeMode,
              mode,
            );

            if (mode === "owner") {
              const source = yield* Cloudflare.resolveSource(props);

              const built = yield* source.build(
                Cloudflare.makeSourceContext({
                  id: "Crawler",
                  fqn: worker.FQN,
                  workerName: "crawler",
                  props,
                  compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
                  stack: compiled,
                  dotAlchemy: dir,
                }),
              );

              assert.ok(built.bundle);

              const bytes = built.bundle.files.reduce(
                (sum, file) => sum + (file.path.endsWith(".map") ? 0 : file.content.length),
                0,
              );

              console.log(
                "Bundled the crawler Worker and workflows (" + bytes + " bytes uncompressed).",
              );
            }

            const bindings = yield* Output.evaluate(compiled.bindings.Crawler, {
              BristolCrawl: { workflowName: "bristol-crawl" },
              BristolDaily: { workflowName: "bristol-daily" },
              PypDaily: { workflowName: "pyp-daily" },
              ProviderLinkDaily: { workflowName: "provider-link-daily" },
              Crawler: { workerName: "test-crawler" },
              DatabaseConnection: {
                hyperdriveId: "test-hd",
                origin: {
                  scheme: "postgresql",
                  host: "db.invalid",
                  user: "test",
                  database: "test",
                  password: "fixture",
                },
              },
              CrawlReceipts: { bucketName: "test-receipts" },
            });

            const rows = yield* Schema.decodeUnknownEffect(CronBindings)(bindings);
            assert.deepEqual(
              rows.flatMap((b) => b.data.crons ?? []),
              mode === "disabled" ? [] : ["30 16 * * *"],
            );
          }),
        { stage: "parallel" },
      ).pipe(
        Effect.provideService(Artifacts, makeScopedArtifacts(createArtifactStore(), "Crawler")),
        Effect.provideService(ArtifactStore, createArtifactStore()),
        Effect.provideService(AlchemyContext, { dotAlchemy: dir, dev: false, adopt: false }),
        Effect.provide(layerNonInteractive()),
        Effect.provide(Alchemy.inMemoryState()),
        Effect.provide(BunServices.layer),
      ),
    );
  }

  const at = Date.parse("2026-12-02T16:30:00Z");
  assert.deepEqual(scheduledRun(at), { id: "provider-links-2026-12-02", params: { at } });
  console.log("Synthesized disabled, overlap and owner crawler registrations.");
} finally {
  await rm(dir, { recursive: true, force: true });
}
