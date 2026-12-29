import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Config, Effect, Option } from "effect";
import { fileURLToPath } from "node:url";
import { assembleSite } from "../src/infrastructure/site-assets.ts";
import { assembleCarSitemap, readCarSitemapInput } from "./assemble-car-sitemap.ts";

NodeRuntime.runMain(
  Effect.gen(function* () {
    const marketing = fileURLToPath(new URL("../../../marketing/dist/client/", import.meta.url));
    const digest = yield* Config.option(Config.NonEmptyString("CAR_SITEMAP_SHA256"));

    if (Option.isSome(digest)) {
      const folder = fileURLToPath(new URL("../../../marketing/.astro/", import.meta.url));
      yield* assembleCarSitemap(marketing, yield* readCarSitemapInput(folder, digest.value));
    }

    yield* assembleSite(
      marketing,
      fileURLToPath(new URL("../web/dist/client/", import.meta.url)),
      fileURLToPath(new URL("../.generated/site/", import.meta.url)),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
