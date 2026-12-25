import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Option } from "effect";
import type { requestDatabase } from "../infrastructure/database.ts";
import { retryOwedBountyRefunds } from "./service.ts";
import { bountyStripeConnectSecret } from "./stripe-connect.ts";

const refundCron = "25 * * * *";

// Runs in the Account Worker because only it holds the Stripe Connect key. Stages without the key,
// such as previews, get no trigger.
export const scheduleBountyRefunds = Effect.fnUntraced(function* (
  database: Effect.Success<typeof requestDatabase>,
) {
  if (
    !globalThis.__ALCHEMY_RUNTIME__ &&
    Option.isNone(yield* bountyStripeConnectSecret.pipe(Effect.orDie))
  )
    return;

  yield* Cloudflare.Workers.cron(refundCron, () =>
    Effect.gen(function* () {
      const result = yield* retryOwedBountyRefunds.pipe(Effect.provide(database));

      if (result.owed > 0) yield* Effect.logInfo("Bounty refund retry", result);
    }).pipe(Effect.tapCause(() => Effect.logError("Bounty refund retry failed"))),
  );
});
