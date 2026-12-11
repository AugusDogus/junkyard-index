import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createBristolPairing = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE crawl_budget.bristol_day(
    day date PRIMARY KEY, mode text NOT NULL CHECK(mode IN ('independent','paired','vercel-only')),
    ordinary_run uuid, fallback_run uuid, worker_start bigint, opened_at bigint,
    quarantine text, sealed_documents integer CHECK(sealed_documents BETWEEN 1 AND 26001),
    CHECK (fallback_run IS NULL OR (mode='vercel-only' AND fallback_run IS DISTINCT FROM ordinary_run)),
    CHECK (worker_start IS NULL OR (to_timestamp(worker_start/1000.0) AT TIME ZONE 'UTC')::date=day),
    CHECK (opened_at IS NULL OR (to_timestamp(opened_at/1000.0) AT TIME ZONE 'UTC')::date=day)
  )`;
  yield* sql`CREATE TABLE crawl_budget.bristol_slot(
    day date NOT NULL REFERENCES crawl_budget.bristol_day(day), ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 26000),
    url text NOT NULL, attempt uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
    ordinary_demand boolean NOT NULL, worker_demand boolean NOT NULL,
    bytes integer CHECK(bytes BETWEEN 1 AND 2097152), sha256 text CHECK(sha256 ~ '^[a-f0-9]{64}$'),
    PRIMARY KEY(day,ordinal), CHECK (ordinary_demand OR worker_demand), CHECK ((bytes IS NULL)=(sha256 IS NULL))
  )`;
  yield* sql`CREATE FUNCTION crawl_budget.fence_bristol_slot() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Bristol observations cannot be deleted during parallel operation'; END IF;
      IF (NEW.day,NEW.ordinal,NEW.url,NEW.attempt) IS DISTINCT FROM (OLD.day,OLD.ordinal,OLD.url,OLD.attempt)
        OR (OLD.ordinary_demand AND NOT NEW.ordinary_demand) OR (OLD.worker_demand AND NOT NEW.worker_demand)
        OR (OLD.sha256 IS NOT NULL AND (NEW.sha256,NEW.bytes) IS DISTINCT FROM (OLD.sha256,OLD.bytes))
        THEN RAISE EXCEPTION 'Bristol document identity, prior demands and closed bytes are immutable'; END IF;
      RETURN NEW;
    END $$`;
  yield* sql`CREATE TRIGGER fence_bristol_slot BEFORE UPDATE OR DELETE ON crawl_budget.bristol_slot
    FOR EACH ROW EXECUTE FUNCTION crawl_budget.fence_bristol_slot()`;
  // Operator can select fallback only after an explicit quarantine. A missing body never releases a pending charge.
  yield* sql`CREATE FUNCTION crawl_budget.fence_bristol_mode() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Bristol dispatch days cannot be deleted during parallel operation'; END IF;
      IF NEW.day<>OLD.day OR (OLD.ordinary_run IS NOT NULL AND NEW.ordinary_run IS DISTINCT FROM OLD.ordinary_run)
        OR (OLD.fallback_run IS NOT NULL AND NEW.fallback_run IS DISTINCT FROM OLD.fallback_run)
        OR (OLD.worker_start IS NOT NULL AND NEW.worker_start IS DISTINCT FROM OLD.worker_start)
        OR (OLD.opened_at IS NOT NULL AND NEW.opened_at IS DISTINCT FROM OLD.opened_at)
        OR (OLD.quarantine IS NOT NULL AND NEW.quarantine IS DISTINCT FROM OLD.quarantine)
        OR (OLD.sealed_documents IS NOT NULL AND NEW.sealed_documents IS DISTINCT FROM OLD.sealed_documents)
        THEN RAISE EXCEPTION 'Bristol run identity, quarantine and closure are immutable'; END IF;
      IF NEW.mode<>OLD.mode AND (OLD.mode<>'paired' OR NEW.mode<>'vercel-only' OR NEW.quarantine IS NULL OR NEW.sealed_documents IS NOT NULL
        OR EXISTS (SELECT FROM crawl_budget.bristol_slot s JOIN crawl_budget.attempt a ON a.id=s.attempt WHERE s.day=OLD.day AND a.finished_at IS NULL))
        THEN RAISE EXCEPTION 'Bristol day cannot change mode with a pending charge, completed publication or unfenced crawl'; END IF;
      RETURN NEW;
    END $$`;
  yield* sql`CREATE TRIGGER fence_bristol_mode BEFORE UPDATE OR DELETE ON crawl_budget.bristol_day
    FOR EACH ROW EXECUTE FUNCTION crawl_budget.fence_bristol_mode()`;
});
