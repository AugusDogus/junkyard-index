import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import type { ChunkYardIssue } from "./contracts.ts";
import type { HandoffBucket } from "./handoff-store.ts";
import { reportUnreadYards, unreadCause, type UnreadYardsWebhook } from "./unread-yards.ts";

const CHECK =
  "Boat initial page blocked/timed out: dingsautoparts.com is not read again today: the Cloudflare check did not clear, after it already had one new browser today.";

const SKIPPED =
  "Boat circuit breaker tripped: 2 consecutive Boat tenants (dings, premier) failed on their initial page (blocked or timed out)";

const blocked = (code: string, reason = CHECK): ChunkYardIssue => ({
  code,
  disposition: "blocked",
  reason,
});

function memoryBucket() {
  const objects = new Map<string, string>();

  // SAFETY: the alert only gets and puts one text object.
  const bucket = {
    get: (key) => {
      const text = objects.get(key);

      return Effect.succeed(
        text === undefined
          ? null
          : {
              text: () => Effect.succeed(text),
              arrayBuffer: () => Effect.die("unused"),
              body: null,
            },
      );
    },
    put: (key, value) =>
      Effect.sync(() => {
        objects.set(key, String(value));

        return {};
      }),
  } as HandoffBucket;

  return { bucket, objects };
}

const run = (
  test: (tools: {
    readonly read: (day: string, ...yards: string[]) => Effect.Effect<void, unknown>;
    readonly report: (
      day: string,
      issues?: readonly ChunkYardIssue[],
      delivered?: boolean,
    ) => Effect.Effect<UnreadYardsWebhook["data"] | null>;
    readonly dropCars: (yard: string) => Effect.Effect<void, unknown>;
  }) => Effect.Effect<void, unknown>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE SCHEMA inventory`;
      yield* sql`CREATE TABLE inventory.crawl_publication (source text, yard text, day date, PRIMARY KEY(source,yard,day))`;
      yield* sql`CREATE TABLE inventory.vehicle (vin text PRIMARY KEY, source text, location_code text, missing_since_at bigint)`;
      // Another source's yard of the same name must not matter.
      yield* sql`INSERT INTO inventory.crawl_publication VALUES ('pyp','dings','2026-12-01')`;

      const { bucket, objects } = memoryBucket();

      yield* test({
        read: (day, ...yards) =>
          Effect.forEach(yards, (yard) =>
            Effect.andThen(
              sql`INSERT INTO inventory.crawl_publication VALUES ('urgiis',${yard},${day}::date)`,
              sql`INSERT INTO inventory.vehicle VALUES (${yard},'urgiis',${yard},NULL) ON CONFLICT DO NOTHING`,
            ),
          ).pipe(Effect.asVoid),
        dropCars: (yard) =>
          sql`UPDATE inventory.vehicle SET missing_since_at = 1 WHERE location_code = ${yard}`.pipe(
            Effect.asVoid,
          ),
        report: (day, issues = [], delivered = true) =>
          Effect.gen(function* () {
            let sent: UnreadYardsWebhook["data"] | null = null;

            objects.set(
              `diagnostics/v1/${day}/urgiis/run.json`,
              JSON.stringify({
                version: 1,
                source: "urgiis",
                day,
                runId: "run",
                recordedAt: 1,
                outcome: "published",
                yardIssues: issues,
                warnings: [],
                errors: [],
              }),
            );

            yield* reportUnreadYards({
              source: "urgiis",
              day,
              runId: "run",
              database: Layer.succeed(SqlClient.SqlClient, sql),
              bucket,
              send: (input) =>
                Effect.sync(() => {
                  sent = input.data;

                  return delivered;
                }),
            });

            return sent;
          }),
      });
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );

describe("reportUnreadYards", () => {
  it("names the blocked yards the first night, daily while it lasts, and once when they are back", async () => {
    await run(({ read, report }) =>
      Effect.gen(function* () {
        yield* read("2026-12-29", "eagle", "dings", "premier", "lentini-ringoes");
        yield* read("2026-12-29", "lentini-port-murray");
        expect(yield* report("2026-12-29")).toBeNull();

        yield* read("2026-12-30", "eagle");
        const issues = [blocked("dings"), blocked("premier"), blocked("lentini", SKIPPED)];
        const first = yield* report("2026-12-30", issues);
        expect(first).toMatchObject({ source: "urgiis", day: "2026-12-30", total: 4, back: [] });
        expect(first?.unread.map(({ yard, cause, lastRead }) => [yard, cause, lastRead])).toEqual([
          ["dings", "check refused", "2026-12-29"],
          ["lentini-port-murray", "not tried, because the first yards did not open", "2026-12-29"],
          ["lentini-ringoes", "not tried, because the first yards did not open", "2026-12-29"],
          ["premier", "check refused", "2026-12-29"],
        ]);
        expect(first?.summary).toBe(
          "4 urgiis yards not updated on 2026-12-30: dings, premier (check refused, cars from 2026-12-29); lentini-port-murray, lentini-ringoes (not tried, because the first yards did not open, cars from 2026-12-29). The site still shows those cars.",
        );

        // Published again the same day, with nothing new to say.
        expect(yield* report("2026-12-30", issues)).toBeNull();

        yield* read("2026-12-31", "eagle", "lentini-ringoes", "lentini-port-murray", "premier");
        const second = yield* report("2026-12-31", [blocked("dings")]);
        expect(second?.unread.map(({ yard, missed }) => [yard, missed])).toEqual([["dings", 2]]);
        expect(second?.back).toEqual(["lentini-port-murray", "lentini-ringoes", "premier"]);

        yield* read("2027-01-01", "eagle", "dings", "premier");
        yield* read("2027-01-01", "lentini-ringoes", "lentini-port-murray");
        expect(yield* report("2027-01-01")).toMatchObject({
          total: 0,
          back: ["dings"],
          summary: "Updated again: dings.",
        });
        expect(yield* report("2027-01-01")).toBeNull();
      }),
    );
  }, 20_000);

  it("reports a yard that goes quiet without a reason after two nights, and not one without cars", async () => {
    await run(({ read, report, dropCars }) =>
      Effect.gen(function* () {
        yield* read("2026-12-28", "eagle", "norbs", "closed");
        yield* dropCars("closed");
        yield* read("2026-12-29", "eagle");
        expect(yield* report("2026-12-29")).toBeNull();

        yield* read("2026-12-30", "eagle");
        const quiet = yield* report("2026-12-30");
        expect(quiet?.unread).toEqual([
          {
            yard: "norbs",
            lastRead: "2026-12-28",
            missed: 2,
            cause: "no reason recorded",
          },
        ]);

        // Its cars were taken down meanwhile: it is not back, and not news.
        yield* dropCars("norbs");
        yield* read("2026-12-31", "eagle");
        expect(yield* report("2026-12-31")).toBeNull();
      }),
    );
  }, 20_000);

  it("counts the source's own publications, so a pause makes no yard overdue", async () => {
    await run(({ read, report }) =>
      Effect.gen(function* () {
        yield* read("2026-12-25", "eagle", "norbs");
        yield* read("2026-12-30", "eagle");
        expect(yield* report("2026-12-30")).toBeNull();
        yield* read("2026-12-31", "eagle");
        expect((yield* report("2026-12-31"))?.unread).toMatchObject([{ yard: "norbs", missed: 2 }]);
      }),
    );
  }, 20_000);

  it("leaves out a yard the drop guard holds, and says when one was read but held", async () => {
    const preserved = (code: string, reason: string): ChunkYardIssue => ({
      code,
      disposition: "preserved",
      reason,
    });

    await run(({ read, report }) =>
      Effect.gen(function* () {
        yield* read("2026-12-28", "eagle", "big", "kept");
        yield* read("2026-12-29", "eagle");
        yield* read("2026-12-30", "eagle");

        const held = yield* report("2026-12-30", [
          preserved(
            "big",
            "Yard big dropped from 1100 to 5 vehicles (99.5% drop, threshold >60% with prior >=50; held day 2 of 2 before confirmation). Existing inventory stays preserved.",
          ),
          preserved(
            "kept",
            "Yard kept has 40/100 kept vehicles (40%, limit 30%). Existing inventory stays preserved.",
          ),
        ]);

        expect(held?.summary).toBe(
          "1 urgiis yard not updated on 2026-12-30: kept (read, but held: too many of its cars could not be confirmed, cars from 2026-12-28). The site still shows those cars.",
        );
        yield* read("2026-12-31", "eagle", "big");
        expect((yield* report("2026-12-31"))?.back).toEqual([]);
      }),
    );
  }, 20_000);

  it("repeats weekly once a yard missed more than seven publications", async () => {
    await run(({ read, report }) =>
      Effect.gen(function* () {
        const days = Array.from({ length: 24 }, (_, index) =>
          new Date(Date.UTC(2026, 11, 1 + index)).toISOString().slice(0, 10),
        );

        yield* read(days[0] ?? "", "eagle", "closed");
        const sent: number[] = [];

        for (const [index, day] of days.entries()) {
          if (index === 0) continue;

          yield* read(day, "eagle");

          if ((yield* report(day)) !== null) sent.push(index);
        }

        expect(sent).toEqual([2, 3, 4, 5, 6, 7, 14, 21]);
      }),
    );
  }, 20_000);

  it("gives the whole number when it lists only the first forty", async () => {
    await run(({ read, report }) =>
      Effect.gen(function* () {
        const many = Array.from({ length: 60 }, (_, index) => `y${100 + index}`);
        yield* read("2026-12-29", "eagle", ...many);
        yield* read("2026-12-30", "eagle");

        const sent = yield* report(
          "2026-12-30",
          many.map((code) => blocked(code)),
        );

        expect(sent?.total).toBe(60);
        expect(sent?.unread).toHaveLength(40);
        expect(sent?.summary).toStartWith(
          "60 urgiis yards not updated on 2026-12-30, the first 40 being: y100, ",
        );
        expect(
          yield* report(
            "2026-12-30",
            many.map((code) => blocked(code)),
          ),
        ).toBeNull();
      }),
    );
  }, 20_000);

  it("never ends the lane it runs in, even when the database layer crashes or hangs", async () => {
    const { bucket } = memoryBucket();

    const lane = (database: Layer.Layer<SqlClient.SqlClient, string>) =>
      reportUnreadYards({
        source: "urgiis",
        day: "2026-12-30",
        runId: "run",
        bucket,
        database,
        send: () => Effect.succeed(true),
      }).pipe(Effect.as("next source"));

    const crash = Layer.effect(SqlClient.SqlClient, Effect.die(new Error("layer crashed")));
    const refused = Layer.effect(SqlClient.SqlClient, Effect.fail("connection refused"));
    const hangs = Layer.effect(SqlClient.SqlClient, Effect.never);

    expect(
      await Effect.runPromise(
        Effect.all([lane(crash), lane(refused), lane(hangs), Effect.succeed("other lane")], {
          concurrency: "unbounded",
        }),
      ),
    ).toEqual(["next source", "next source", "next source", "other lane"]);
  }, 20_000);

  it("sends a message again when it did not arrive", async () => {
    await run(({ read, report }) =>
      Effect.gen(function* () {
        yield* read("2026-12-29", "eagle", "dings");
        yield* read("2026-12-30", "eagle");
        expect(yield* report("2026-12-30", [blocked("dings")], false)).not.toBeNull();
        expect(yield* report("2026-12-30", [blocked("dings")])).not.toBeNull();
        expect(yield* report("2026-12-30", [blocked("dings")])).toBeNull();
      }),
    );
  }, 20_000);

  it("says why in a few words, for both readers", () => {
    expect(
      [
        CHECK,
        SKIPPED,
        "URG IIS dings returned HTTP403 at https://dingsautoparts.com/; Response: cf-mitigated=challenge",
        "dingsautoparts.com is not read again today: Kernel had no room for a browser for 10 minutes",
        "az is not read again today: URG's daily Kernel cap of $0.90 is spent",
        "Kernel refuses new browsers, because its own spending cap or plan limit is reached",
        "failed in 3 separate chunks. Kernel usage ledger (kernel_browser_usage) for urgiis is unreadable",
        "the replies of 3 chunks were lost today, and with them what happened to its yards",
        "az is not read again today: Kernel closed its browser, after it already had one new browser today",
        "az is not read again today: it already stopped earlier today",
        "12 model pages failed in a row",
      ].map(unreadCause),
    ).toEqual([
      "check refused",
      "not tried, because the first yards did not open",
      "check refused",
      "Kernel busy",
      "spending cap reached",
      "spending cap reached",
      "spending ledger down",
      "lost replies",
      "Kernel closed its browser",
      "check refused",
      "read failed",
    ]);
  });
});
