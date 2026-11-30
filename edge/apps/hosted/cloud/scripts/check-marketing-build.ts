import * as NodeServices from "@effect/platform-node/NodeServices";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import { makeSourceContext, resolveSource } from "alchemy/Cloudflare/Workers";
import { Effect, Schema } from "effect";
import {
  marketingBuild,
  marketingCompatibility,
  marketingUploadBudget,
} from "../src/infrastructure/worker-build.ts";

class InvalidUpload extends Schema.TaggedError<InvalidUpload>()("InvalidUpload", {
  message: Schema.String,
}) {}

await Effect.runPromise(
  Effect.gen(function* () {
    const id = "MarketingBudget";

    const props = {
      main: new URL("../src/marketing.ts", import.meta.url).href,
      build: marketingBuild,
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

    if (!output.bundle)
      return yield* new InvalidUpload({ message: "Missing marketing Worker bundle." });
    let bytes = 0;

    for (const file of output.bundle.files) {
      if (!file.path.endsWith(".map")) bytes += Buffer.byteLength(file.content);
    }

    yield* Effect.logInfo("Marketing Worker upload", { bytes });

    if (bytes > marketingUploadBudget)
      return yield* new InvalidUpload({
        message: `Marketing uploads ${bytes} bytes, exceeding Executor's 1,000,000-byte budget.`,
      });
  }).pipe(
    Effect.scoped,
    Effect.provideService(Artifacts, makeScopedArtifacts(createArtifactStore(), "MarketingBudget")),
    Effect.provide(NodeServices.layer),
  ),
);
