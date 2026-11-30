import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { fileURLToPath } from "node:url";
import { assembleSite } from "../src/infrastructure/site-assets.ts";

NodeRuntime.runMain(
  assembleSite(
    fileURLToPath(new URL("../../../marketing/dist/", import.meta.url)),
    fileURLToPath(new URL("../web/dist/client/", import.meta.url)),
    fileURLToPath(new URL("../.generated/site/", import.meta.url)),
  ).pipe(Effect.provide(NodeServices.layer)),
);
