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
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { projectSearchRows } from "../search/publish.ts";
import { tickInboxWindow } from "./window.ts";

const now = Date.parse("2025-11-30T18:00:00.000Z");
const bound = now - 60_001;
const lower = bound - 10_000;
const day = 86_400_000;

test("pins a published window and advances only the channels whose observed matches were retained", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createInventory;
      yield* createSearch;
      yield* addVehicleSpecFilters;
      yield* createReconciliations;
      yield* createCrawlerPublication;
      yield* addPublicationClock;
      yield* createSearchVisibility;
      yield* createAuth;
      yield* createAlertPreferences;
      yield* createAlertHandoff;
      yield* createAlertInbox;
      yield* createSourceCensus;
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
        ('unknown','fixture','Unsupported','','{"near":{"lat":1,"lng":1,"radiusMiles":25}}',true,false,to_timestamp(${lower}::float8/1000))`;
      yield* sql`UPDATE alerts.saved_search SET last_matched_publication_sequence=99 WHERE id='ahead'`;
      yield* sql`UPDATE alerts.saved_search SET alert_quarantined_at=to_timestamp(1),alert_quarantine_reason='prior filter'
      WHERE id='delivery'`;
      yield* sql`INSERT INTO alerts.legacy_ingestion_run VALUES('run','{"id":"run","status":"success","stage":"released"}')`;
      yield* sql`INSERT INTO alerts.search_notification_intent(id,run_id,publication_sequence,saved_search_id,user_id,channel,
      search_match_version,channel_config_version,payload) VALUES('copied','run',41,'delivery','fixture','email',1,1,'{}')`;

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
