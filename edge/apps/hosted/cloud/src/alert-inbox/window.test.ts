import { expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createAlertHandoff } from "../migrations/alert-handoff.ts";
import { createAlertInbox } from "../migrations/alert-inbox.ts";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { indexGuestPhraseFields } from "@junkyard-index/search/phrase-index";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { projectSearchRows } from "../search/publish.ts";
import { tickInboxWindow } from "./window.ts";

const now = Date.parse("2025-11-30T18:00:00.000Z");
const bound = now - 60_001;
const lower = bound - 10_000;
const day = 86_400_000;

const createTables = Effect.gen(function* () {
  yield* createInventory;
  yield* createSearch;
  yield* createYardPoints;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
  yield* createReconciliations;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createSearchVisibility;
  yield* createAuth;
  yield* createAlertPreferences;
  yield* createAlertHandoff;
  yield* createAlertInbox;
  yield* createSourceCensus;
});

test("pins a published window and advances only the channels whose observed matches were retained", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createTables;
      expect((yield* tickInboxWindow(now)).status).toBe("unarmed");
      yield* sql`INSERT INTO inventory.seed(singleton,sha256,yards,vehicles) VALUES(true,repeat('a',64),1,3)`;
      yield* sql`INSERT INTO alerts.transfer_generation VALUES(true,'test','auth','fixture',40,40,0,0)`;
      expect((yield* tickInboxWindow(now)).status).toBe("waiting");
      yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES ('pyp','a','Test Yard','Dayton','Ohio',0)`;
      yield* sql`INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,
      first_seen_at,last_seen_at,missing_run_count,first_sighting)
      SELECT v.vin,'pyp',2005,'Toyota','Corolla','a','Test Yard','Ohio','OH',0,0,v.stamp,v.stamp,0,v.kind FROM
      (VALUES ('1TEST000000000001',${bound - 1000}::bigint,'arrival'),
              ('1TEST000000000002',${bound - 1000}::bigint,'yard_backfill'),
              ('1TEST000000000003',${lower}::bigint,'arrival')) v(vin,stamp,kind)`;
      yield* projectSearchRows(sql`inventory.vehicle v`);
      yield* sql`INSERT INTO inventory.search_visibility VALUES(true,${lower},'[]','[{"source":"pyp","publishedAt":null}]')`;
      yield* sql`INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed,committed_at)
      VALUES('pyp','a','2025-11-29',0,repeat('b',64),3,3,${bound - 1000})`;
      yield* sql`INSERT INTO auth."user"(id,name,email) VALUES('fixture','Fixture','fixture@example.invalid')`;
      yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,discord_alerts_enabled,last_checked_at)
      VALUES ('delivery','fixture','Eligible','', '{}',true,true,to_timestamp(${lower}::float8/1000)),
        ('null','fixture','Initialize only','','{}',true,false,NULL),
        ('ahead','fixture','Ahead of the window','','{}',true,false,NULL),
        ('unknown','fixture','Unsupported','','{"unknown":true}',true,false,to_timestamp(${lower}::float8/1000))`;
      yield* sql`UPDATE alerts.saved_search SET last_matched_publication_sequence=99 WHERE id='ahead'`;
      yield* sql`UPDATE alerts.saved_search SET alert_quarantined_at=to_timestamp(1),alert_quarantine_reason='prior filter'
      WHERE id='delivery'`;
      yield* sql`INSERT INTO alerts.search_alert_check(id,day,status,checked_through,started_at,last_progress_at,completed_at)
        VALUES('check','2025-11-29','complete',now(),now(),now(),now())`;
      yield* sql`INSERT INTO alerts.search_notification_intent(id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,
      search_match_version,channel_config_version,payload) VALUES('copied','check',41,'delivery','fixture','email',1,1,'{}')`;

      expect((yield* tickInboxWindow(now - 1000)).status).toBe("waiting");
      expect(yield* tickInboxWindow(now)).toEqual({
        status: "complete",
        searchesProcessed: 4,
        intentsCreated: 1,
        deferredSearches: 3,
      });

      const captures = yield* sql`SELECT channel,payload::jsonb->'match'->'count' AS count,
      payload::jsonb->'match'->'previewVehicles'->0->>'vin' AS vin FROM alerts.inbox_intent`;

      expect(captures).toEqual([{ channel: "discord", count: 1, vin: "1TEST000000000001" }]);
      expect(
        yield* sql`SELECT saved_search_id FROM alerts.inbox_search_window ORDER BY saved_search_id`,
      ).toEqual([{ saved_search_id: "null" }]);
      expect(
        yield* sql`SELECT id FROM alerts.saved_search WHERE last_checked_at IS NULL ORDER BY id`,
      ).toEqual([{ id: "ahead" }, { id: "null" }]);
      expect(
        yield* sql`SELECT id FROM alerts.saved_search WHERE alert_quarantined_at=to_timestamp(1) AND alert_quarantine_reason='prior filter'`,
      ).toEqual([{ id: "delivery" }]);
      expect((yield* tickInboxWindow(now)).searchesProcessed).toBe(0);

      // A newer publication supplies the previously colliding email lane with a
      // new identity. Discord already covered this arrival and must not resend.
      yield* sql`INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed,committed_at)
      VALUES('pyp','a','2025-12-01',0,repeat('c',64),3,3,${bound + day - 1000})`;
      expect((yield* tickInboxWindow(now + day)).intentsCreated).toBe(1);
      expect(
        yield* sql`SELECT channel,publication_sequence::int AS seq FROM alerts.inbox_intent ORDER BY seq`,
      ).toEqual([
        { channel: "discord", seq: 41 },
        { channel: "email", seq: 42 },
      ]);
      expect(yield* sql`SELECT id FROM alerts.search_notification_intent`).toEqual([
        { id: "copied" },
      ]);
      yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled)
      SELECT 'a-fixture-' || lpad(n::text,2,'0'),'fixture','Baseline','','{}',true FROM generate_series(1,51) AS fixture(n)`;
      expect(yield* tickInboxWindow(now + 2 * day)).toEqual({
        status: "paused",
        searchesProcessed: 50,
        intentsCreated: 0,
        deferredSearches: 0,
      });
      yield* sql`INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed,committed_at)
      VALUES('pyp','a','2025-12-02',0,repeat('d',64),3,3,${bound + 2 * day - 1000})`;
      expect(yield* tickInboxWindow(now + 2 * day)).toEqual({
        status: "waiting",
        searchesProcessed: 0,
        intentsCreated: 0,
        deferredSearches: 0,
      });
      expect(
        yield* sql`SELECT search_cursor,status FROM alerts.inbox_check WHERE day='2025-12-02'`,
      ).toEqual([{ search_cursor: "a-fixture-50", status: "running" }]);
      expect(
        yield* sql`SELECT count(*)::int AS count FROM alerts.inbox_search_window WHERE saved_search_id LIKE 'a-fixture-%'`,
      ).toEqual([{ count: 50 }]);
      expect(yield* sql`SELECT count(*)::int AS count FROM alerts.inbox_intent`).toEqual([
        { count: 2 },
      ]);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

test("a search passed over by earlier checks starts from a fresh baseline, then alerts on new arrivals", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createTables;
      yield* indexGuestPhraseFields;
      yield* sql`INSERT INTO inventory.seed(singleton,sha256,yards,vehicles) VALUES(true,repeat('a',64),2,4)`;
      yield* sql`INSERT INTO alerts.transfer_generation VALUES(true,'test','auth','fixture',40,40,0,0)`;
      yield* sql`INSERT INTO inventory.search_visibility VALUES(true,${lower},'[]','[{"source":"pyp","publishedAt":null}]')`;
      yield* sql`INSERT INTO auth."user"(id,name,email) VALUES('fixture','Fixture','fixture@example.invalid')`;
      yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES
        ('pyp','near','Near Yard','Dayton','Ohio',0),('pyp','far','Far Yard','Reno','Nevada',0)`;

      const arrive = Effect.fnUntraced(function* (vin: string, stamp: number, yard = "near") {
        const [lat, lng] = yard === "near" ? [39.76, -84.19] : [39.53, -119.81];
        yield* sql`INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,
          first_seen_at,last_seen_at,missing_run_count,first_sighting)
          VALUES(${vin},'pyp',2006,'Ford','F-150',${yard},${yard},'Ohio','OH',${lat},${lng},${stamp},${stamp},0,'arrival')`;
        yield* projectSearchRows(sql`(SELECT * FROM inventory.vehicle WHERE vin=${vin}) v`);
      });

      const publish = (date: string, committed: number) =>
        sql`INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed,committed_at)
          VALUES('pyp','near',${date},0,repeat('b',64),1,1,${committed})`;

      const alerted = (date: string) =>
        sql`SELECT saved_search_id AS id, (SELECT string_agg(v->>'vin',',' ORDER BY v->>'vin')
            FROM jsonb_array_elements(payload::jsonb->'match'->'previewVehicles') v) AS vins
          FROM alerts.inbox_intent WHERE alert_check_id=${"shadow:" + date} ORDER BY id COLLATE "C"`;

      const passedOver = {
        distance: ["", '{"near":{"lat":39.7,"lng":-84.2,"radiusMiles":25}}'],
        expression: ["", '{"expression":"make:Ford (year:2006 OR year:2007)"}'],
        hyphen: ["f-150", "{}"],
        or: ["ford OR honda", "{}"],
        quotes: ['"F-150"', "{}"],
        year: ["2006 ford", "{}"],
      };

      const ids = Object.keys(passedOver);

      for (const [id, [query, filters]] of [
        ...Object.entries(passedOver),
        ["plain", ["ford", "{}"]],
        ["unreadable", ["ford", '{"unknown":true}']],
        // Postgres refuses a NUL character, which must not stop everyone else's alerts.
        ["nul-expression", ["", JSON.stringify({ expression: 'make:"a\\u0000b"' })]],
        ["nul-make", ["ford", JSON.stringify({ makes: ["a\0b"] })]],
      ] as const)
        yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,last_checked_at)
          VALUES(${id},'fixture',${id},${query},${filters},true,to_timestamp(${lower}::float8/1000))`;

      // Yesterday's check matched only the plain search and completed anyway.
      yield* arrive("1TEST000000000001", bound - 5000);
      yield* publish("2025-11-30", bound - 1000);
      yield* sql`INSERT INTO alerts.inbox_check(id,day,status,last_progress_at,checked_through,publication_sequence,search_cursor,deferred_searches)
        VALUES('shadow:2025-11-30','2025-11-30','complete',to_timestamp(${now}::float8/1000),to_timestamp(${bound}::float8/1000),41,'year',7)`;
      yield* sql`INSERT INTO alerts.inbox_search_window VALUES('plain',1,to_timestamp(${bound}::float8/1000))`;

      // Saved after that check, so nothing passed it over.
      yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,last_checked_at)
        VALUES('recent','fixture','Recent','f-150','{}',true,to_timestamp(${bound + 10_000}::float8/1000))`;

      yield* arrive("1TEST000000000002", bound + 20_000);
      yield* publish("2025-12-01", bound + day - 1000);
      expect(yield* tickInboxWindow(now + day)).toMatchObject({
        status: "complete",
        deferredSearches: 3,
      });
      expect(yield* alerted("2025-12-01")).toEqual([
        { id: "plain", vins: "1TEST000000000002" },
        { id: "recent", vins: "1TEST000000000002" },
      ]);

      yield* arrive("1TEST000000000003", bound + day + 20_000);
      yield* arrive("1TEST000000000004", bound + day + 20_000, "far");
      yield* publish("2025-12-02", bound + 2 * day - 1000);
      expect((yield* tickInboxWindow(now + 2 * day)).deferredSearches).toBe(3);
      expect(yield* alerted("2025-12-02")).toEqual(
        [...ids, "plain", "recent"].sort().map((id) => ({
          id,
          vins: id === "distance" ? "1TEST000000000003" : "1TEST000000000003,1TEST000000000004",
        })),
      );
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);
