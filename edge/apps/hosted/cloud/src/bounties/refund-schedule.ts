import * as Cloudflare from "alchemy/Cloudflare";
import { Clock, Effect, Option } from "effect";
import type { requestDatabase } from "../infrastructure/database.ts";
import { alertStalledDeals, resendProblems } from "./problems.ts";
import { retryOwedBountyRefunds, settleStaleCheckouts } from "./service.ts";
import { bountyStripeConnectSecret, checkBountyStripeConnectReadiness } from "./stripe-connect.ts";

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

  const settleCheckouts = Effect.gen(function* () {
    const result = yield* settleStaleCheckouts.pipe(Effect.provide(database));

    if (result.stale > 0) yield* Effect.logInfo("Bounty checkout check", result);
  }).pipe(Effect.tapCause(() => Effect.logError("Bounty checkout check failed")));

  const retryRefunds = Effect.gen(function* () {
    const result = yield* retryOwedBountyRefunds.pipe(Effect.provide(database));

    if (result.owed > 0) yield* Effect.logInfo("Bounty refund retry", result);
  }).pipe(Effect.tapCause(() => Effect.logError("Bounty refund retry failed")));

  const sendProblems = Effect.gen(function* () {
    const result = yield* resendProblems.pipe(Effect.provide(database));

    if (result.unsent > 0) yield* Effect.logInfo("Bounty problems sent again", result);
  }).pipe(Effect.tapCause(() => Effect.logError("Bounty problem resend failed")));

  const findStalled = Effect.gen(function* () {
    const result = yield* alertStalledDeals.pipe(Effect.provide(database));

    if (result.stalled > 0) yield* Effect.logInfo("Stalled bounties", result);
  }).pipe(Effect.tapCause(() => Effect.logError("Stalled bounty check failed")));

  // Run readiness verification twice daily (00:00 and 12:00 UTC) so setup alerts do not spam hourly.
  const checkReadiness = Effect.gen(function* () {
    const hour = new Date(yield* Clock.currentTimeMillis).getUTCHours();

    if (hour !== 0 && hour !== 12) return;

    yield* checkBountyStripeConnectReadiness;
  }).pipe(Effect.tapCause(() => Effect.logError("Bounty Stripe Connect readiness check failed")));

  // Checkouts go first: a payment found on a cancelled bounty is a refund to send. A failure there
  // must not stop the refunds or the readiness check.
  yield* Cloudflare.Workers.cron(refundCron, () =>
    settleCheckouts.pipe(
      Effect.ignore,
      Effect.andThen(retryRefunds),
      Effect.ignore,
      Effect.andThen(sendProblems),
      Effect.ignore,
      Effect.andThen(findStalled),
      Effect.ignore,
      Effect.andThen(checkReadiness),
    ),
  );
});
