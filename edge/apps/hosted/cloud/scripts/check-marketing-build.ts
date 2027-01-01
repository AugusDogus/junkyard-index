import { spawnSync } from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import { makeSourceContext, resolveSource } from "alchemy/Cloudflare/Workers";
import { Effect, Schema } from "effect";
import {
  accountBuild,
  accountUploadBudget,
  apiBuild,
  apiUploadBudget,
  dashboardBuild,
  dashboardUploadBudget,
  marketingBuild,
  marketingCompatibility,
  marketingUploadBudget,
  ogImageBuild,
  ogImageUploadBudget,
  workerBuild,
} from "../src/infrastructure/worker-build.ts";

class InvalidUpload extends Schema.TaggedError<InvalidUpload>()("InvalidUpload", {
  message: Schema.String,
}) {}

for (const [id, main, build, budget] of [
  ["MarketingBudget", "../src/marketing.ts", marketingBuild, marketingUploadBudget],
  ["AccountBudget", "../src/account.ts", accountBuild, accountUploadBudget],
  ["ApiBudget", "../src/api.ts", apiBuild, apiUploadBudget],
  ["DashboardBudget", "../src/dashboard.ts", dashboardBuild, dashboardUploadBudget],
  ["OgImageBudget", "../src/og-image.ts", ogImageBuild, ogImageUploadBudget],
  ["SnapshotsBudget", "../src/snapshot-worker.ts", workerBuild, 1_000_000],
  ["SitePagesBudget", "../src/site-worker.ts", workerBuild, 1_000_000],
] as const) {
  await Effect.runPromise(
    Effect.gen(function* () {
      const props = {
        main: new URL(main, import.meta.url).href,
        build,
      };

      const source = yield* resolveSource(props);

      const output = yield* source.build(
        makeSourceContext({
          id,
          fqn: id,
          workerName: id,
          props,
          compatibility: marketingCompatibility,
          stack: { name: "junkyard-index-rewrite", stage: "parallel" },
        }),
      );

      if (!output.bundle) return yield* new InvalidUpload({ message: "Missing Worker bundle." });
      let bytes = 0;

      for (const file of output.bundle.files) {
        if (!file.path.endsWith(".map")) bytes += Buffer.byteLength(file.content);

        if (/\.m?js$/u.test(file.path)) {
          const syntax = spawnSync("node", ["--check", "--input-type=module"], {
            input: file.content,
          });

          if (syntax.status !== 0)
            return yield* new InvalidUpload({
              message: `${id}: invalid JavaScript in ${file.path}. Check the Alchemy build transform.`,
            });
        }
      }

      yield* Effect.logInfo("Worker upload", { id, bytes });

      if (bytes > budget)
        return yield* new InvalidUpload({
          message: `${id} uploads ${bytes} bytes, exceeding its ${budget}-byte budget.`,
        });
    }).pipe(
      Effect.scoped,
      Effect.provideService(Artifacts, makeScopedArtifacts(createArtifactStore(), id)),
      Effect.provide(NodeServices.layer),
    ),
  );
}
