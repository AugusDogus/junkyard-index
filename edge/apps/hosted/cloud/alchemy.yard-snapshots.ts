import * as Command from "alchemy/Command";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Output from "alchemy/Output";
import { Effect } from "effect";
import { dashboardAssets } from "./src/infrastructure/dashboard-assets-bucket.ts";

/**
 * Fills the yard snapshots when their format is new to this stage. The Worker that reads them
 * depends on the result, so a release never serves yard pages before their data exists.
 * Any other release does nothing here: the Snapshots Worker keeps them current.
 */
export const yardSnapshotFill = Effect.gen(function* () {
  const bucket = yield* dashboardAssets;
  const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;

  const fill = yield* Command.Exec("YardSnapshotFill", {
    command: "bun scripts/sync-yard-snapshots.ts",
    env: { YARD_SNAPSHOT_ACCOUNT: accountId, YARD_SNAPSHOT_BUCKET: bucket.bucketName },
    memo: {
      include: [
        "src/yard-snapshots/objects.ts",
        "src/yard-snapshots/format.ts",
        "src/yard-snapshots/filter-lists.ts",
        "src/bounties/match-format.ts",
        "src/yard-snapshots/site-directory.ts",
        "src/site-snapshots/format.ts",
      ],
    },
  });

  return fill.hash.input.pipe(Output.map((format) => format ?? "unknown"));
}).pipe(Effect.orDie);
