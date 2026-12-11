import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// A UTC day chooses its physical transport once. An ordinary reserve day may
// follow a quarantined paired day, with a fresh measured budget.
export const createTulsaPairing = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE crawl_budget.tulsa_day (
    day date PRIMARY KEY, mode text NOT NULL CHECK (mode IN ('independent','paired','vercel-only')),
    ordinary_run uuid, worker_start bigint, opened_at bigint, quarantine text, sealed boolean NOT NULL DEFAULT false,
    CHECK (worker_start IS NULL OR (mode='paired' AND (to_timestamp(worker_start/1000.0) AT TIME ZONE 'UTC')::date=day)),
    CHECK (opened_at IS NULL OR (mode='paired' AND (to_timestamp(opened_at/1000.0) AT TIME ZONE 'UTC')::date=day)),
    CHECK (ordinary_run IS NULL OR mode IN ('paired','vercel-only')),
    CHECK (quarantine IS NULL OR (mode='paired' AND length(quarantine)>0)),
    CHECK (NOT sealed OR (mode='paired' AND ordinary_run IS NOT NULL AND worker_start IS NOT NULL AND opened_at IS NOT NULL AND quarantine IS NULL))
  )`;
  yield* sql`CREATE TABLE crawl_budget.tulsa_slot (
    day date NOT NULL REFERENCES crawl_budget.tulsa_day(day), ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND 5),
    url text NOT NULL CHECK (url=CASE ordinal WHEN 0 THEN 'https://chasencarsauto.com/' WHEN 5 THEN 'https://chasencarsauto.com/'
      WHEN 1 THEN 'https://chasencarsauto.com/visit-our-yard/' WHEN 4 THEN 'https://chasencarsauto.com/visit-our-yard/' ELSE 'https://chasencarsauto.com/inventory/' END),
    attempt uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE, ordinary_demand boolean NOT NULL, worker_demand boolean NOT NULL,
    bytes integer CHECK (bytes BETWEEN 1 AND 2097152), sha256 text CHECK (sha256 ~ '^[a-f0-9]{64}$'), sent_at bigint, received_at bigint,
    PRIMARY KEY(day,ordinal), CHECK (ordinary_demand OR worker_demand),
    CHECK ((sha256 IS NULL AND bytes IS NULL AND sent_at IS NULL AND received_at IS NULL) OR
      (sha256 IS NOT NULL AND bytes IS NOT NULL AND sent_at IS NOT NULL AND received_at IS NOT NULL AND ordinary_demand AND worker_demand
      AND sent_at<=received_at AND (to_timestamp(sent_at/1000.0) AT TIME ZONE 'UTC')::date=day
      AND (to_timestamp(received_at/1000.0) AT TIME ZONE 'UTC')::date=day))
  )`;
  yield* sql`CREATE FUNCTION crawl_budget.fence_tulsa_day() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Tulsa dispatch days cannot be deleted'; END IF;
      IF (NEW.day,NEW.mode) IS DISTINCT FROM (OLD.day,OLD.mode)
        OR (OLD.ordinary_run IS NOT NULL AND NEW.ordinary_run IS DISTINCT FROM OLD.ordinary_run)
        OR (OLD.worker_start IS NOT NULL AND NEW.worker_start IS DISTINCT FROM OLD.worker_start)
        OR (OLD.opened_at IS NOT NULL AND NEW.opened_at IS DISTINCT FROM OLD.opened_at)
        OR (OLD.quarantine IS NOT NULL AND NEW.quarantine IS DISTINCT FROM OLD.quarantine)
        OR (OLD.sealed AND NOT NEW.sealed)
        THEN RAISE EXCEPTION 'Tulsa dispatch mode, run identity, quarantine and seal are immutable'; END IF;
      RETURN NEW;
    END $$`;
  yield* sql`CREATE TRIGGER fence_tulsa_day BEFORE UPDATE OR DELETE ON crawl_budget.tulsa_day FOR EACH ROW EXECUTE FUNCTION crawl_budget.fence_tulsa_day()`;
  yield* sql`CREATE FUNCTION crawl_budget.fence_tulsa_slot() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Tulsa document identities cannot be deleted'; END IF;
      IF (NEW.day,NEW.ordinal,NEW.url,NEW.attempt) IS DISTINCT FROM (OLD.day,OLD.ordinal,OLD.url,OLD.attempt)
        OR (OLD.ordinary_demand AND NOT NEW.ordinary_demand) OR (OLD.worker_demand AND NOT NEW.worker_demand)
        OR (OLD.sha256 IS NOT NULL AND (NEW.sha256,NEW.bytes,NEW.sent_at,NEW.received_at) IS DISTINCT FROM (OLD.sha256,OLD.bytes,OLD.sent_at,OLD.received_at))
        THEN RAISE EXCEPTION 'Tulsa document identity, demands and receipt are immutable'; END IF;
      RETURN NEW;
    END $$`;
  yield* sql`CREATE TRIGGER fence_tulsa_slot BEFORE UPDATE OR DELETE ON crawl_budget.tulsa_slot FOR EACH ROW EXECUTE FUNCTION crawl_budget.fence_tulsa_slot()`;
});
