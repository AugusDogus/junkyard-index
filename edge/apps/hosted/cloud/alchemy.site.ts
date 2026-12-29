import { join } from "node:path";
import { buyerTelemetry } from "./alchemy.telemetry.ts";
import * as Command from "alchemy/Command";
import { Config, Effect, Option } from "effect";

/** Ships code and static pages only. Pages that show inventory render from stored snapshots. */
export const marketingSite = Effect.gen(function* () {
  const artifact = yield* Config.option(Config.NonEmptyString("JUNKYARD_SITE_ARTIFACT_DIR"));

  if (Option.isSome(artifact)) {
    return yield* Command.Build("Site", {
      command: "bash scripts/verify-site-artifact.sh",
      env: { JUNKYARD_SITE_ARTIFACT_DIR: artifact.value },
      outdir: join(artifact.value, "site"),
      memo: { include: ["scripts/verify-site-artifact.sh", join(artifact.value, "site.sha256")] },
    });
  }

  const telemetry = yield* buyerTelemetry;

  return yield* Command.Build("Site", {
    cwd: "../../..",
    command: "bun run build:site",
    outdir: "apps/hosted/cloud/.generated/site",
    env: {
      PUBLIC_JUNKYARD_TELEMETRY_TOKEN: telemetry?.token ?? "",
      PUBLIC_JUNKYARD_TELEMETRY_HOST: telemetry?.host ?? "",
      VITE_JUNKYARD_TELEMETRY_TOKEN: telemetry?.token ?? "",
      VITE_JUNKYARD_TELEMETRY_HOST: telemetry?.host ?? "",
    },
  });
}).pipe(Effect.orDie);
