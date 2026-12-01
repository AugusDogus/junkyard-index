import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { ensureInstance } from "../pullapart/workflow-fanout.ts";
import { liveEnabled } from "../pullapart/workflow-context.ts";
import { dayId, type PullapartDay } from "../pullapart/workflow-run.ts";
import { PullapartDaily } from "./pullapart-daily.ts";

export const registerPullapartSchedule = Effect.gen(function* () {
  const daily = yield* PullapartDaily;

  if (!(yield* liveEnabled)) return;
  yield* Cloudflare.Workers.cron("0 7 * * *", (fire) => {
    const params: PullapartDay = {
      day: new Date(fire.scheduledTime).toISOString().slice(0, 10),
      mode: "live",
    };

    const id = dayId(params);

    return ensureInstance(id, daily.create({ id, params }).pipe(Effect.asVoid), (key) =>
      daily.get(key).pipe(Effect.flatMap((instance) => instance.status())),
    ).pipe(
      Effect.tapError((error) =>
        Effect.logError("Pull-A-Part scheduled Workflow could not start", error),
      ),
    );
  });
}).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive));
