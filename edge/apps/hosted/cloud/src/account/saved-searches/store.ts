import { FullTrial } from "@junkyard-index/marketing/pricing-plans";
import {
  ALERT_TARGET_REQUIRED_MESSAGE,
  hasSavedSearchAlertTarget,
  SavedSearchCommand,
  SavedSearchFilters,
  savedSearchCriteriaKey,
  type SavedSearchRow,
  type SaveOnceResult,
  type SaveSearchOnce,
} from "@junkyard-index/search/saved-search";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

export class SavedSearchProblem extends Schema.TaggedError<SavedSearchProblem>()(
  "SavedSearchProblem",
  {
    status: Schema.Literals([400, 403, 404, 409, 412, 503]),
    message: Schema.String,
  },
) {}

type Tier = "free" | "lite" | "full" | "unconfirmed";

const FREE_SAVED_SEARCH_LIMIT = 1;

const FREE_LIMIT_MESSAGE = `Free accounts include 1 saved search. Delete or edit your existing search, or get ${FullTrial.planLabel} for unlimited saved searches and arrival alerts.`;

type Publication = Effect.Effect<number, SavedSearchProblem, SqlClient.SqlClient>;

type Create = Extract<SavedSearchCommand, { action: "create" }>;

type Edit = Extract<SavedSearchCommand, { action: "update" }>;

const StoredRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  query: Schema.String,
  filters: Schema.String,
  emailAlertsEnabled: Schema.Boolean,
  discordAlertsEnabled: Schema.Boolean,
});

const criteria = Schema.decodeUnknownOption(Schema.fromJsonString(SavedSearchFilters));

const columns = (sql: SqlClient.SqlClient) => sql`id, name, query, filters,
  email_alerts_enabled AS "emailAlertsEnabled", discord_alerts_enabled AS "discordAlertsEnabled"`;

export const listSavedSearches = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(StoredRow))(
    yield* sql`SELECT ${columns(sql)} FROM alerts.saved_search
      WHERE user_id=${userId} ORDER BY created_at, id`,
  );

  // Existing malformed legacy filters are displayed as empty in the settings list.
  return rows.map((row): SavedSearchRow => ({
    ...row,
    filters: Option.getOrElse(criteria(row.filters), () => ({})),
  }));
});

export const savedSearchDiscordReady = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ ready: Schema.Boolean })),
  )(
    yield* sql`SELECT (coalesce(discord_id, '') <> '' AND discord_app_installed) AS ready
      FROM auth."user" WHERE id=${userId}`,
  );

  return row?.ready ?? false;
});

const ownedRow = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: string,
  id: string,
) {
  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(StoredRow))(
    yield* sql`SELECT ${columns(sql)} FROM alerts.saved_search
      WHERE user_id=${userId} AND id=${id} FOR UPDATE`,
  );

  if (!row)
    return yield* new SavedSearchProblem({ status: 404, message: "Saved search not found." });

  return row;
});

const unconfirmedPlan = () =>
  new SavedSearchProblem({
    status: 503,
    message: "Subscription status could not be verified. No changes were made. Please try again.",
  });

const planAccess = Effect.fnUntraced(function* (
  tier: Tier,
  userId: string,
  command: Exclude<SavedSearchCommand, { action: "delete" }>,
) {
  const enableDiscord =
    command.action === "alerts"
      ? command.enabled && command.channel === "discord"
      : "discordAlertsEnabled" in command && command.discordAlertsEnabled;

  const enableEmail =
    command.action === "alerts"
      ? command.enabled && command.channel === "email"
      : "emailAlertsEnabled" in command && command.emailAlertsEnabled;

  if (tier === "unconfirmed") return yield* unconfirmedPlan();

  if ((enableEmail || enableDiscord) && tier !== "full")
    return yield* new SavedSearchProblem({
      status: 403,
      message: `Email and Discord alerts are included with ${FullTrial.planLabel}. Upgrade at /pricing to enable alerts.`,
    });

  if (enableDiscord && !(yield* savedSearchDiscordReady(userId)))
    return yield* new SavedSearchProblem({
      status: 412,
      message:
        "Set up Discord in notification settings before enabling Discord alerts. No changes were saved.",
    });
});

const publicationSequence = (publication: Publication) =>
  publication.pipe(
    Effect.filterOrFail(
      (sequence) => Number.isSafeInteger(sequence) && sequence >= 0,
      () =>
        new SavedSearchProblem({
          status: 503,
          message:
            "The current inventory publication could not be confirmed. Try again after publication recovers.",
        }),
    ),
  );

/** Makes an account's saves wait for each other, so each one sees the searches before it. */
const lockSaves = (sql: SqlClient.SqlClient, userId: string) =>
  sql`SELECT id FROM auth."user" WHERE id=${userId} FOR UPDATE`;

const create = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: string,
  draft: Omit<Create, "action">,
  publication: Publication,
  id: string = crypto.randomUUID(),
) {
  const email = draft.emailAlertsEnabled ?? false;
  const discord = draft.discordAlertsEnabled ?? false;

  if ((email || discord) && !hasSavedSearchAlertTarget(draft.query, draft.filters))
    return yield* new SavedSearchProblem({
      status: 400,
      message: ALERT_TARGET_REQUIRED_MESSAGE,
    });

  const start = yield* publicationSequence(publication);
  yield* sql`INSERT INTO alerts.saved_search
    (id,user_id,name,query,filters,email_alerts_enabled,discord_alerts_enabled,
     email_start_sequence,discord_start_sequence,last_checked_at)
    VALUES (${id},${userId},${draft.name},${draft.query},${JSON.stringify(draft.filters)},${email},${discord},
      ${start},${start},CASE WHEN ${email || discord} THEN now() END)`;

  return { id };
});

const update = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: string,
  old: typeof StoredRow.Type,
  draft: Edit,
  publication: Publication,
) {
  const filters = criteria(old.filters);

  const changed =
    Option.isNone(filters) ||
    savedSearchCriteriaKey(old.query, filters.value) !==
      savedSearchCriteriaKey(draft.query, draft.filters);

  const email = draft.emailAlertsEnabled ?? old.emailAlertsEnabled;
  const discord = draft.discordAlertsEnabled ?? old.discordAlertsEnabled;
  const canAlert = hasSavedSearchAlertTarget(draft.query, draft.filters);

  if ((email || discord) && !canAlert)
    return yield* new SavedSearchProblem({
      status: 400,
      message: ALERT_TARGET_REQUIRED_MESSAGE,
    });

  const emailChanged = email !== old.emailAlertsEnabled;
  const discordChanged = discord !== old.discordAlertsEnabled;
  const startEmail = changed || (email && emailChanged);
  const startDiscord = changed || (discord && discordChanged);
  const start = startEmail || startDiscord ? yield* publicationSequence(publication) : null;

  const check =
    changed || (!old.emailAlertsEnabled && !old.discordAlertsEnabled && (email || discord));

  yield* sql`UPDATE alerts.saved_search SET name=${draft.name}, query=${draft.query}, filters=${JSON.stringify(draft.filters)},
    email_alerts_enabled=${email}, discord_alerts_enabled=${discord},
    email_alerts_paused_for_billing=email_alerts_paused_for_billing AND ${canAlert && draft.emailAlertsEnabled === undefined},
    discord_alerts_paused_for_billing=discord_alerts_paused_for_billing AND ${canAlert && draft.discordAlertsEnabled === undefined},
    search_match_version=search_match_version+${Number(changed)},
    email_config_version=email_config_version+${Number(emailChanged)}, discord_config_version=discord_config_version+${Number(discordChanged)},
    email_start_sequence=CASE WHEN ${startEmail} THEN ${start}::bigint ELSE email_start_sequence END,
    discord_start_sequence=CASE WHEN ${startDiscord} THEN ${start}::bigint ELSE discord_start_sequence END,
    last_matched_publication_sequence=CASE WHEN ${changed} THEN ${start}::bigint ELSE last_matched_publication_sequence END,
    alert_quarantined_at=CASE WHEN ${changed} THEN NULL ELSE alert_quarantined_at END,
    alert_quarantine_reason=CASE WHEN ${changed} THEN NULL ELSE alert_quarantine_reason END,
    last_checked_at=CASE WHEN ${check} THEN now() ELSE last_checked_at END, updated_at=now()
    WHERE user_id=${userId} AND id=${draft.id}`;

  if (changed || emailChanged || discordChanged) {
    yield* sql`UPDATE alerts.search_notification_intent i SET status='cancelled',cancelled_at=now(),
      claim_token=NULL,last_error='saved_search_settings_changed' FROM alerts.saved_search s
      WHERE s.id=${draft.id} AND s.user_id=${userId} AND i.user_id=s.user_id AND i.saved_search_id=s.id
      AND i.delivered_at IS NULL AND i.cancelled_at IS NULL
      AND ((${changed} AND i.search_match_version<>s.search_match_version)
        OR (${emailChanged} AND i.channel='email' AND i.channel_config_version<>s.email_config_version)
        OR (${discordChanged} AND i.channel='discord' AND i.channel_config_version<>s.discord_config_version))`;
  }

  return { id: draft.id };
});

const toggle = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: string,
  old: typeof StoredRow.Type,
  input: Extract<SavedSearchCommand, { action: "alerts" }>,
  publication: Publication,
) {
  const start = input.enabled ? yield* publicationSequence(publication) : null;
  const enabled = sql(input.channel + "_alerts_enabled");
  const paused = sql(input.channel + "_alerts_paused_for_billing");
  const version = sql(input.channel + "_config_version");
  const sequence = sql(input.channel + "_start_sequence");
  yield* sql`UPDATE alerts.saved_search SET ${enabled}=${input.enabled},${paused}=false,${version}=${version}+1,
    ${sequence}=coalesce(${start}::bigint,${sequence}),
    last_checked_at=CASE WHEN ${input.enabled && !old.emailAlertsEnabled && !old.discordAlertsEnabled} THEN now() ELSE last_checked_at END,
    updated_at=now() WHERE user_id=${userId} AND id=${input.id}`;

  if (!input.enabled)
    yield* sql`UPDATE alerts.search_notification_intent SET status='cancelled',cancelled_at=now(),
      claim_token=NULL,last_error='alert_channel_disabled' WHERE saved_search_id=${input.id}
      AND user_id=${userId} AND channel=${input.channel} AND delivered_at IS NULL AND cancelled_at IS NULL`;

  return { id: input.id };
});

export const mutateSavedSearch = Effect.fnUntraced(function* (
  userId: string,
  tier: Tier,
  input: SavedSearchCommand,
  publication: Publication,
) {
  const command = yield* Schema.decodeUnknownEffect(SavedSearchCommand)(input);
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      if (command.action === "delete") {
        yield* sql`DELETE FROM alerts.saved_search WHERE user_id=${userId} AND id=${command.id}`;

        return { id: command.id };
      }

      if (command.action === "alerts") {
        const old = yield* ownedRow(sql, userId, command.id);

        if (command.enabled) {
          yield* planAccess(tier, userId, command);
          const filters = criteria(old.filters);

          if (Option.isNone(filters) || !hasSavedSearchAlertTarget(old.query, filters.value))
            return yield* new SavedSearchProblem({
              status: 400,
              message: ALERT_TARGET_REQUIRED_MESSAGE,
            });
        }

        return yield* toggle(sql, userId, old, command, publication);
      }

      yield* planAccess(tier, userId, command);

      if (tier === "free" && (command.action === "create" || command.action === "copy")) {
        yield* lockSaves(sql, userId);

        const [countRow] = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ count: Schema.NumberFromString })),
        )(
          yield* sql`SELECT count(*)::text AS count FROM alerts.saved_search WHERE user_id=${userId}`,
        );

        if ((countRow?.count ?? 0) >= FREE_SAVED_SEARCH_LIMIT) {
          return yield* new SavedSearchProblem({
            status: 403,
            message: FREE_LIMIT_MESSAGE,
          });
        }
      }

      if (command.action === "copy") {
        const old = yield* ownedRow(sql, userId, command.id);
        const filters = criteria(old.filters);

        if (Option.isNone(filters))
          return yield* new SavedSearchProblem({
            status: 409,
            message:
              "The stored filters could not be read. Edit the original search before copying it.",
          });

        // Copy the search criteria without enrolling a second set of notifications.
        return yield* create(
          sql,
          userId,
          { name: command.name, query: old.query, filters: filters.value },
          publication,
        );
      }

      if (command.action === "create") return yield* create(sql, userId, command, publication);

      return yield* update(
        sql,
        userId,
        yield* ownedRow(sql, userId, command.id),
        command,
        publication,
      );
    }),
  );
});

/** For a save that finishes by itself after signing in: at most one copy, and never a replacement. */
export const saveSearchOnce = Effect.fnUntraced(function* (
  userId: string,
  tier: Tier,
  command: SaveSearchOnce,
  publication: Publication,
) {
  const sql = yield* SqlClient.SqlClient;

  if (tier === "unconfirmed") return yield* unconfirmedPlan();

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* lockSaves(sql, userId);

      const rows = yield* listSavedSearches(userId);
      const { requestId: id, name } = command;
      const saved = { outcome: "saved", id, name, tier } satisfies SaveOnceResult;

      if (rows.some((row) => row.id === id)) return saved;

      const key = savedSearchCriteriaKey(command.query, command.filters);
      const same = rows.find((row) => savedSearchCriteriaKey(row.query, row.filters) === key);

      if (same)
        return {
          outcome: "already_saved",
          id: same.id,
          name: same.name,
          tier,
        } satisfies SaveOnceResult;

      if (tier === "free" && rows.length >= FREE_SAVED_SEARCH_LIMIT)
        return { outcome: "limit" } satisfies SaveOnceResult;

      const taken = yield* sql`SELECT 1 FROM alerts.saved_search WHERE id=${id}`;

      if (taken.length > 0)
        return yield* new SavedSearchProblem({
          status: 409,
          message: "This search could not be saved. Nothing was changed. Save it again.",
        });

      yield* create(
        sql,
        userId,
        { name: command.name, query: command.query, filters: command.filters },
        publication,
        id,
      );

      return saved;
    }),
  );
});
