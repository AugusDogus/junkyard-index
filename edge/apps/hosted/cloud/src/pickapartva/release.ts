import { Effect, Schema } from "effect";
import { digest, uuid } from "../native-archive/contract.ts";
import { conflict } from "../publication/source-policy.ts";
import { PickapartvaAcceptance } from "./closure.ts";
import { preparePickapartvaDay } from "./prepare.ts";
import { publishPreparedPickapartvaDay } from "./publish.ts";

const pins = {
  day: PickapartvaAcceptance.fields.day,
  runId: uuid,
  acceptanceSha256: digest,
  manifestSha256: digest,
};

export const PickapartvaRelease = Schema.Union([
  Schema.Struct({ action: Schema.Literal("verify"), ...pins }),
  Schema.Struct({ action: Schema.Literal("publish"), ...pins, priorClosureSha256: digest }),
]);

export function runPickapartvaRelease<E>(
  input: typeof PickapartvaRelease.Type,
  instanceId: string,
  read: (key: string, maxBytes: number) => Effect.Effect<Uint8Array, E>,
) {
  return Effect.gen(function* () {
    const release = yield* Schema.decodeUnknownEffect(PickapartvaRelease)(input, {
      onExcessProperty: "error",
    });

    if (instanceId !== `pickapartva-${release.action}-${release.day}-${release.runId}`)
      return yield* conflict(
        "Virginia Workflow instance must match the operation, day and source run.",
      );

    const prefix = `closures/pickapartva/${release.day}/${release.runId}/`;
    const accepted = yield* read(prefix + release.acceptanceSha256 + ".json", 32_768);
    const manifest = yield* read(prefix + release.manifestSha256 + ".json", 8_388_608);

    const prepared = yield* preparePickapartvaDay(
      release.acceptanceSha256,
      release.manifestSha256,
      accepted,
      manifest,
      { readIfSize: read },
      release,
    );

    const evidence = {
      day: release.day,
      runId: release.runId,
      documents: prepared.documents,
      snapshotSha256: prepared.snapshotSha256,
      accepted: prepared.acceptance.unique,
      yards: prepared.acceptance.yards,
    };

    if (release.action === "verify") return { action: release.action, evidence };

    if (prepared.acceptance.yards.some((yard) => yard.updatedAt === undefined))
      return yield* conflict(
        "Virginia publication needs each ordinary yard update timestamp. Seal the yard rows from the accepted run.",
      );

    const receipt = yield* publishPreparedPickapartvaDay(prepared, release.priorClosureSha256);

    return { action: release.action, evidence, receipt };
  });
}
