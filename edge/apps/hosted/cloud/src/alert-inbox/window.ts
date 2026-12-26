import {
  alertCriteria,
  AlertRequest,
  matchAlertInSnapshot,
} from "@junkyard-index/search/alert-match";
import { SavedSearchFilters, savedSearchUrl } from "@junkyard-index/search/saved-search";
import { SearchUrl } from "@junkyard-index/search/url";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { HiddenYardRef } from "@junkyard-index/inventory/yard-freshness";
import { readSearchVisibility } from "../search-visibility.ts";

const natural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const batchSize = 50;
const strict = { onExcessProperty: "error" } as const;
const parseFilters = Schema.decodeUnknownOption(Schema.fromJsonString(SavedSearchFilters), strict);
const parseRequest = Schema.decodeUnknownEffect(AlertRequest, strict);

const generation = Schema.Struct({
  transfer: Schema.String,
  snapshot: Schema.String,
  sequence: Schema.NullOr(natural),
  head: natural,
});

const check = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["running", "complete", "superseded"]),
  bound: natural,
  sequence: natural,
  transfer: Schema.NullOr(Schema.String),
  snapshot: Schema.NullOr(Schema.String),
  cursor: Schema.NullOr(Schema.String),
  deferred: natural,
});

const search = Schema.Struct({
  id: Schema.String,
  owner: Schema.String,
  name: Schema.String,
  query: Schema.String,
  filters: Schema.String,
  version: natural,
  email: Schema.Boolean,
  discord: Schema.Boolean,
  emailVersion: natural,
  discordVersion: natural,
  emailStart: natural,
  discordStart: natural,
  lower: Schema.NullOr(natural),
  emailLower: Schema.NullOr(natural),
  discordLower: Schema.NullOr(natural),
  lastMatched: natural,
  passedThrough: Schema.NullOr(natural),
});

/**
 * Alerts used to match only plain words. Completed checks passed over a search
 * with distance, an expression, a year or other query syntax without telling its
 * owner. This picks out those searches so their first match starts fresh.
 */
function wasUnsupported(query: string, filters: SavedSearchFilters) {
  const words = query.trim() ? query.trim().split(/\s+/u) : [];

  return (
    filters.near !== undefined ||
    filters.expression !== undefined ||
    words.length > 20 ||
    words.some((word) => !/^[a-z0-9]+$/iu.test(word) || /^(?:and|or|not|\d{4})$/iu.test(word)) ||
    (words.length > 1 && /^\d{2}$/u.test(words[0] ?? ""))
  );
}

class InboxWindowError extends Schema.TaggedError<InboxWindowError>()("InboxWindowError", {
  message: Schema.String,
}) {}

type Status = "unarmed" | "waiting" | "paused" | "complete";

function result(status: Status, searchesProcessed = 0, intentsCreated = 0, deferredSearches = 0) {
  return { status, searchesProcessed, intentsCreated, deferredSearches };
}

const matchSearch = Effect.fnUntraced(function* (
  row: typeof search.Type,
  window: typeof check.Type,
  hiddenSources: (typeof AlertRequest.Type)["hiddenSources"],
  hiddenYards: readonly HiddenYardRef[],
  yardConfirmedAt: ReadonlyMap<string, number | null>,
  nowMs: number,
) {
  const sql = yield* SqlClient.SqlClient;

  if (row.lastMatched > window.sequence) return { deferred: 1, intents: 0 };
  const filters = parseFilters(row.filters);

  if (Option.isNone(filters)) return { deferred: 1, intents: 0 };

  const request = yield* parseRequest({
    query: row.query,
    filters: filters.value,
    lastCheckedAtMs: row.lower,
    checkedThroughMs: window.bound,
    hiddenSources,
    ...(hiddenYards.length ? { hiddenYards } : undefined),
  }).pipe(Effect.tap(alertCriteria), Effect.option);

  if (Option.isNone(request)) return { deferred: 1, intents: 0 };
  const skippedThrough = wasUnsupported(row.query, filters.value) ? row.passedThrough : null;
  const matches = new Map<number, Effect.Success<ReturnType<typeof matchAlertInSnapshot>>>();
  let intents = 0;
  let deferred = 0;

  for (const channel of ["email", "discord"] as const) {
    if (!row[channel]) continue;
    const version = channel === "email" ? row.emailVersion : row.discordVersion;
    const start = channel === "email" ? row.emailStart : row.discordStart;
    const lower = channel === "email" ? row.emailLower : row.discordLower;
    const passedOver = lower !== null && skippedThrough !== null && lower < skippedThrough;

    // A newly enabled search, or one that earlier checks passed over, first
    // establishes its baseline without a digest.
    if (start < window.sequence && lower !== null && lower < window.bound && !passedOver) {
      const match =
        matches.get(lower) ??
        (yield* matchAlertInSnapshot(
          { ...request.value, lastCheckedAtMs: lower },
          yardConfirmedAt,
        ));

      matches.set(lower, match);

      if (match.matchedCount) {
        const payload = JSON.stringify({
          searchId: row.id,
          searchName: row.name,
          query: row.query,
          searchUrl:
            "https://junkyardindex.com" +
            SearchUrl.format("/search", savedSearchUrl(row.query, filters.value)),
          match: { count: match.matchedCount, previewVehicles: match.vehicles },
        });

        const inserted =
          yield* sql`INSERT INTO alerts.inbox_intent(id,alert_check_id,saved_search_id,user_id,
          publication_sequence,channel,search_match_version,channel_config_version,payload,created_at) VALUES(
          ${window.id + ":" + row.id + ":" + channel},${window.id},${row.id},${row.owner},${window.sequence},
          ${channel},${row.version},${version},${payload},to_timestamp(${nowMs}::float8/1000))
          ON CONFLICT(saved_search_id,publication_sequence,channel) DO NOTHING RETURNING 1`;

        if (!inserted.length) {
          deferred = 1;
          continue;
        }

        intents++;
      }
    }

    yield* sql`INSERT INTO alerts.inbox_channel_window(saved_search_id,channel,match_version,config_version,checked_through)
      VALUES(${row.id},${channel},${row.version},${version},to_timestamp(${Math.max(lower ?? 0, window.bound)}::float8/1000))
      ON CONFLICT(saved_search_id,channel) DO UPDATE SET match_version=excluded.match_version,config_version=excluded.config_version,
        checked_through=excluded.checked_through`;
  }

  if (deferred) return { deferred, intents };

  yield* sql`INSERT INTO alerts.inbox_search_window(saved_search_id,match_version,checked_through)
    VALUES(${row.id},${row.version},to_timestamp(${Math.max(row.lower ?? 0, window.bound)}::float8/1000))
    ON CONFLICT(saved_search_id) DO UPDATE SET match_version=excluded.match_version,checked_through=excluded.checked_through`;

  return { deferred: 0, intents };
});

export const tickInboxWindow = Effect.fnUntraced(function* (nowMs: number) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 86_400_000 || nowMs > 253402300799999)
    return yield* new InboxWindowError({ message: "Invalid shadow alert clock." });
  const day = new Date(nowMs - 7 * 3_600_000).toISOString().slice(0, 10);
  const due = Date.parse(day + "T18:00:00Z");
  const bound = Math.floor((nowMs - 60_000) / 1000) * 1000 - 1;
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
      // The publisher takes the crawl ledger lock before stamping new arrivals.
      // Acquire it before taking a snapshot, so a long-running writer with a
      // pre-bound stamp cannot become visible only after a search is advanced.
      yield* sql`LOCK TABLE inventory.crawl_publication,inventory.reconciliation,alerts.search_notification_intent IN SHARE MODE`;
      yield* sql`SELECT pg_advisory_xact_lock(hashtext('alerts.inbox.window'),0)`;

      const [g] = yield* Schema.decodeUnknownEffect(Schema.Array(generation))(
        yield* sql`SELECT t.generation AS transfer,coalesce((SELECT sha256 FROM inventory.reconciliation ORDER BY revision DESC LIMIT 1),s.sha256) AS snapshot,
          (SELECT max(sequence)::float8 FROM alerts.search_publication WHERE committed_at<=${bound}) AS sequence,
          t.current_sequence::float8 AS head
          FROM alerts.transfer_generation t CROSS JOIN inventory.seed s WHERE t.singleton AND s.singleton`,
      );

      if (!g) return result("unarmed");

      if (g.sequence !== null && g.sequence === g.head) {
        yield* sql`INSERT INTO alerts.inbox_check(id,day,status,last_progress_at,checked_through,publication_sequence,transfer_generation,snapshot_sha256)
          SELECT ${"shadow:" + day},${day},'running',to_timestamp(${nowMs}::float8/1000),to_timestamp(${bound}::float8/1000),
            ${g.sequence},${g.transfer},${g.snapshot}
          WHERE (${nowMs >= due} OR EXISTS(SELECT 1 FROM alerts.search_alert_check WHERE day=${day}))
            AND NOT EXISTS(SELECT 1 FROM alerts.inbox_check WHERE day>${day})
            AND ${bound} < extract(epoch FROM clock_timestamp())*1000
          ON CONFLICT(day) DO NOTHING`;
      }

      const [window] = yield* Schema.decodeUnknownEffect(Schema.Array(check))(
        yield* sql`SELECT id,status,(extract(epoch FROM checked_through)*1000)::float8 AS bound,
          publication_sequence::float8 AS sequence,transfer_generation AS transfer,snapshot_sha256 AS snapshot,
          search_cursor AS cursor,deferred_searches AS deferred FROM alerts.inbox_check WHERE day=${day} FOR UPDATE`,
      );

      if (!window) return result("waiting");

      if (window.status === "complete") return result("complete", 0, 0, window.deferred);

      if (
        window.status !== "running" ||
        window.transfer !== g.transfer ||
        window.snapshot !== g.snapshot ||
        window.sequence !== g.head
      )
        return result("waiting");

      yield* sql`UPDATE alerts.inbox_check SET status='superseded',last_progress_at=to_timestamp(${nowMs}::float8/1000)
        WHERE day<${day} AND status='running'`;

      const rows = yield* Schema.decodeUnknownEffect(Schema.Array(search))(
        yield* sql`SELECT s.id,s.user_id AS owner,s.name,s.query,s.filters,s.search_match_version AS version,
          s.email_alerts_enabled AS email,s.discord_alerts_enabled AS discord,s.email_config_version AS "emailVersion",
          s.discord_config_version AS "discordVersion",s.email_start_sequence::float8 AS "emailStart",
          s.discord_start_sequence::float8 AS "discordStart",
          s.last_matched_publication_sequence::float8 AS "lastMatched",
          (extract(epoch FROM greatest(s.last_checked_at,w.checked_through))*1000)::float8 AS lower,
          (extract(epoch FROM greatest(s.last_checked_at,w.checked_through,e.checked_through))*1000)::float8 AS "emailLower",
          (extract(epoch FROM greatest(s.last_checked_at,w.checked_through,d.checked_through))*1000)::float8 AS "discordLower",
          (SELECT (extract(epoch FROM max(c.checked_through))*1000)::float8 FROM alerts.inbox_check c
            WHERE c.id<>${window.id} AND (c.status='complete' OR c.search_cursor COLLATE "C" >= s.id)) AS "passedThrough"
          FROM alerts.saved_search s LEFT JOIN alerts.inbox_search_window w ON w.saved_search_id=s.id AND w.match_version=s.search_match_version
          LEFT JOIN alerts.inbox_channel_window e ON e.saved_search_id=s.id AND e.channel='email'
            AND e.match_version=s.search_match_version AND e.config_version=s.email_config_version
          LEFT JOIN alerts.inbox_channel_window d ON d.saved_search_id=s.id AND d.channel='discord'
            AND d.match_version=s.search_match_version AND d.config_version=s.discord_config_version
          WHERE (s.email_alerts_enabled OR s.discord_alerts_enabled) AND
            (${window.cursor}::text IS NULL OR s.id COLLATE "C" > ${window.cursor})
          ORDER BY s.id COLLATE "C" LIMIT ${batchSize} FOR SHARE OF s`,
      );

      const visibility = rows.length ? yield* readSearchVisibility(nowMs) : null;
      const hiddenSources = visibility?.hiddenSources ?? [];
      const hiddenYards = visibility?.hiddenYards ?? [];
      const yardConfirmedAt = visibility?.yardConfirmedAt ?? new Map<string, number | null>();
      let intents = 0;
      let deferred = 0;

      for (const row of rows) {
        const handled = yield* matchSearch(
          row,
          window,
          hiddenSources,
          hiddenYards,
          yardConfirmedAt,
          nowMs,
        );

        intents += handled.intents;
        deferred += handled.deferred;
      }

      const complete = rows.length < batchSize;
      yield* sql`UPDATE alerts.inbox_check SET status=${complete ? "complete" : "running"},
        last_progress_at=to_timestamp(${nowMs}::float8/1000),search_cursor=${rows.at(-1)?.id ?? window.cursor},
        deferred_searches=deferred_searches+${deferred} WHERE id=${window.id}`;

      return result(
        complete ? "complete" : "paused",
        rows.length,
        intents,
        window.deferred + deferred,
      );
    }),
  );
});
