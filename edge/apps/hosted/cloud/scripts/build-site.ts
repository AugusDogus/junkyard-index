import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { fileURLToPath } from "node:url";
import { assembleSite } from "../src/infrastructure/site-assets.ts";

NodeRuntime.runMain(
  Effect.gen(function* () {
    const marketing = fileURLToPath(new URL("../../../marketing/dist/client/", import.meta.url));
    yield* assembleSite(
      marketing,
      fileURLToPath(new URL("../web/dist/client/", import.meta.url)),
      fileURLToPath(new URL("../.generated/site/", import.meta.url)),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
