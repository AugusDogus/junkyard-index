import * as Cloudflare from "alchemy/Cloudflare";
import { RuntimeContext } from "alchemy";
import { Clock, Effect, Schema } from "effect";
import { requestDatabase } from "./database.ts";
import { importLegacyReport, recordResults } from "../provider-links/store.ts";
import { sampleLinks } from "../provider-links/sample.ts";
import { runOwner, plainChecks, browserChecks } from "../provider-links/monitor.ts";
import { cloudflareRender } from "../provider-links/browser-session.ts";
import { readPage } from "../provider-links/read.ts";
import { monitorMode, scheduledRun } from "../provider-links/schedule.ts";
import type { LinkSample } from "../provider-links/check.ts";
import { createHash } from "node:crypto";

const input = Schema.Struct({ at: Schema.Natural });
const legacyStatus = "https://junkyardindex.com/api/status/provider-links";

export class ProviderLinkDaily extends Cloudflare.Workflow<ProviderLinkDaily>()(
  "ProviderLinkDaily",
  Effect.gen(function* () {
    const database = yield* requestDatabase;

    const browser = yield* Cloudflare.Browser("ProviderLinkBrowser").pipe(
      Effect.provide(Cloudflare.Workers.BrowserBinding),
    );

    return (raw: typeof input.Type) =>
      Effect.gen(function* () {
        const { at } = yield* Schema.decodeUnknownEffect(input)(raw);
        const event = yield* Cloudflare.Workflows.WorkflowEvent;
        const run = scheduledRun(at);

        if (event.instanceId !== run.id || run.params.at !== at)
          return yield* Effect.fail(
            new Error("Invalid provider-link daily instance or timestamp."),
          );
        const mode = yield* monitorMode;

        if (mode === "disabled")
          return yield* Effect.fail(new Error("Provider-link monitoring is disabled."));
        const step = yield* Cloudflare.Workflows.WorkflowStep;

        if (mode === "overlap") {
          yield* step.do({
            name: "read-ordinary-observations",
            retries: { limit: 24, delay: "10 minutes", backoff: "constant" },
            effect: Effect.tryPromise(() =>
              fetch(legacyStatus, { redirect: "error", signal: AbortSignal.timeout(20_000) }),
            ).pipe(
              Effect.flatMap((response) => importLegacyReport(response, at)),
              Effect.provide(database),
            ),
          });

          return;
        }

        if (
          new Date(yield* Clock.currentTimeMillis).toISOString().slice(0, 10) !==
          new Date(at).toISOString().slice(0, 10)
        )
          return yield* Effect.fail(
            new Error("Provider-link owner run expired. Do not issue a previous day's reads."),
          );
        const binding = yield* browser.raw.pipe(Effect.provide(RuntimeContext.phantom));
        const render = cloudflareRender(binding);

        // Every physical read, including a redirect or browser asset, goes through the same authority.
        const reader = () => {
          let previous = 0;

          return (samples: readonly LinkSample[], key: string, href: string) =>
            Effect.runPromise(
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;

                if (now < previous + 10_000) yield* Effect.sleep(previous + 10_000 - now);
                const received = yield* readPage(at, samples, key, href);
                previous = yield* Clock.currentTimeMillis;

                return received;
              }).pipe(Effect.provide(database)),
            );
        };

        const physical = {
          retries: { limit: 0, delay: "1 second", backoff: "constant" },
          timeout: "6 minutes",
        } as const;

        yield* Effect.tryPromise(() =>
          runOwner({
            sample: () =>
              Effect.runPromise(
                step.do({
                  name: "sample-live-vehicles",
                  effect: sampleLinks(at).pipe(Effect.provide(database)),
                }),
              ),
            plain: (plan) =>
              Effect.runPromise(
                step.do({
                  name: "plain-" + plan.source,
                  ...physical,
                  effect: Effect.tryPromise(() => plainChecks(plan, reader())),
                }),
              ),
            browser: (group) =>
              Effect.runPromise(
                step.do({
                  name:
                    "browser-" +
                    group.samples[0]?.source +
                    "-" +
                    createHash("sha256").update(group.href).digest("hex").slice(0, 20),
                  ...physical,
                  effect: Effect.tryPromise(() => browserChecks(group, reader(), render)),
                }),
              ),
            record: (results) =>
              Effect.runPromise(
                step.do({
                  name: "record-provider-link-health",
                  effect: recordResults(results, at).pipe(Effect.provide(database)),
                }),
              ),
          }),
        );
      }).pipe(Effect.orDie);
  }),
) {}
