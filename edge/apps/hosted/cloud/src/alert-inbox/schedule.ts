import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect, Option, Schema } from "effect";
import type { requestDatabase } from "../infrastructure/database.ts";
import { storedMatches } from "../bounties/request-matches.ts";
import type { SnapshotReader } from "../yard-snapshots/reader.ts";
import { captureInboxGroups } from "./capture.ts";
import { inboxCronEnabled, inboxKey, validInboxKey } from "./settings.ts";
import { tickInboxWindow } from "./window.ts";

const matchingCron = "40 * * * *";
const deliveryCron = "*/15 * * * *";

const customerAlertsEnabled = Config.Boolean("JUNKYARD_CUSTOMER_ALERTS_ENABLED").pipe(
  Config.withDefault(true),
);

class InvalidInboxSchedule extends Schema.TaggedError<InvalidInboxSchedule>()(
  "InvalidInboxSchedule",
  { message: Schema.String },
) {}

const armedInbox = Effect.gen(function* () {
  const secret = yield* inboxKey;

  return Option.isSome(secret) && (yield* validInboxKey(secret.value));
});

export const scheduleInbox = Effect.fnUntraced(function* (
  database: Effect.Success<typeof requestDatabase>,
  snapshots: SnapshotReader,
) {
  if (!globalThis.__ALCHEMY_RUNTIME__) {
    if (!(yield* inboxCronEnabled.pipe(Effect.orDie))) return;

    if (!(yield* armedInbox.pipe(Effect.orDie)))
      return yield* Effect.die(
        new InvalidInboxSchedule({
          message:
            "Scheduled alert capture requires a valid test inbox key distinct from the oracle key.",
        }),
      );
  }

  // In Workerd's test control plane, scheduledTime can be a Date.
  yield* Cloudflare.Workers.cron(matchingCron, ({ scheduledTime }) =>
    Effect.gen(function* () {
      if (!(yield* inboxCronEnabled) || !(yield* armedInbox) || !(yield* customerAlertsEnabled))
        return;

      const matched = yield* tickInboxWindow(Number(scheduledTime)).pipe(Effect.provide(database));
      yield* Effect.logInfo("Alert inbox matching tick", matched);
    }).pipe(Effect.tapCause(() => Effect.logError("Alert inbox matching tick failed"))),
  );

  yield* Cloudflare.Workers.cron(deliveryCron, ({ scheduledTime }) =>
    Effect.gen(function* () {
      if (!(yield* inboxCronEnabled) || !(yield* armedInbox) || !(yield* customerAlertsEnabled))
        return;

      const captured = yield* captureInboxGroups(
        Number(scheduledTime),
        yield* storedMatches(snapshots),
      ).pipe(Effect.provide(database));

      yield* Effect.logInfo("Alert inbox delivery tick", captured);
    }).pipe(Effect.tapCause(() => Effect.logError("Alert inbox delivery tick failed"))),
  );
});
