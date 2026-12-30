import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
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

      const { bucket } = memoryBucket();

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

            yield* reportUnreadYards({
              source: "urgiis",
              day,
              issues,
              bucket,
              send: (input) =>
                Effect.sync(() => {
                  sent = input.data;

                  return delivered;
                }),
            }).pipe(Effect.provideService(SqlClient.SqlClient, sql));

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
          "4 urgiis yards not read on 2026-12-30: dings, premier (check refused, cars from 2026-12-29); lentini-port-murray, lentini-ringoes (not tried, because the first yards did not open, cars from 2026-12-29). They keep their cars.",
        );

        // Published again the same day, with nothing new to say.
        expect(yield* report("2026-12-30", issues)).toBeNull();

        yield* read("2026-12-31", "eagle", "lentini-ringoes", "lentini-port-murray", "premier");
        const second = yield* report("2026-12-31", [blocked("dings")]);
        expect(second?.unread.map(({ yard, nights }) => [yard, nights])).toEqual([["dings", 2]]);
        expect(second?.back).toEqual(["lentini-port-murray", "lentini-ringoes", "premier"]);

        yield* read("2027-01-01", "eagle", "dings", "premier");
        yield* read("2027-01-01", "lentini-ringoes", "lentini-port-murray");
        expect(yield* report("2027-01-01")).toMatchObject({
          total: 0,
          back: ["dings"],
          summary: "Read again: dings.",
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
            nights: 2,
            cause: "no reason recorded",
            reason: "",
          },
        ]);

        // Its cars were taken down meanwhile: it is not back, and not news.
        yield* dropCars("norbs");
        yield* read("2026-12-31", "eagle");
        expect(yield* report("2026-12-31")).toBeNull();
      }),
    );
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
