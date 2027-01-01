import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import type { SavedSearchCommand } from "@junkyard-index/search/saved-search";
import { Effect, ManagedRuntime, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../../migrations/auth.ts";
import { createAlertPreferences } from "../../migrations/alert-preferences.ts";
import { addSavedSearchAlertPause } from "../../migrations/saved-search-alert-pause.ts";
import {
  listSavedSearches,
  mutateSavedSearch,
  saveSearchOnce,
  SavedSearchProblem,
  savedSearchDiscordReady,
} from "./store.ts";

const db = ManagedRuntime.make(PgliteClient.layer());
const current = Effect.succeed(71);

const unavailable = Effect.fail(
  new SavedSearchProblem({ status: 503, message: "Missing publication sequence." }),
);

type Tier = Parameters<typeof mutateSavedSearch>[1];

const write = (
  tier: Tier,
  command: SavedSearchCommand,
  user = "a",
  seq: Parameters<typeof mutateSavedSearch>[3] = current,
) => db.runPromise(mutateSavedSearch(user, tier, command, seq));

const draft = {
  action: "create",
  name: "Find a Honda",
  query: "civic",
  filters: { makes: ["HONDA"], sortBy: "newest" },
} as const;

const readState = (id: string) =>
  db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      return yield* Schema.decodeUnknownEffect(
        Schema.Tuple([
          Schema.Struct({
            email: Schema.Boolean,
            discord: Schema.Boolean,
            mv: Schema.Int,
            ev: Schema.Int,
            dv: Schema.Int,
            es: Schema.Int,
            ds: Schema.Int,
            matched: Schema.Int,
            checked: Schema.Boolean,
            quarantined: Schema.Boolean,
          }),
        ]),
      )(
        yield* sql`SELECT email_alerts_enabled AS email,discord_alerts_enabled AS discord,
    search_match_version AS mv,email_config_version AS ev,discord_config_version AS dv,
    email_start_sequence::int AS es,discord_start_sequence::int AS ds,
    last_matched_publication_sequence::int AS matched,
    last_checked_at IS NOT NULL AS checked,alert_quarantined_at IS NOT NULL AS quarantined
    FROM alerts.saved_search WHERE id=${id}`,
      );
    }),
  );

const intents = (id: string) =>
  db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`SELECT id,status,last_error,claim_token FROM alerts.search_notification_intent WHERE saved_search_id=${id} ORDER BY id`;
    }),
  );

beforeAll(
  () =>
    db.runPromise(
      Effect.gen(function* () {
        yield* createAuth;
        yield* createAlertPreferences;
        yield* addSavedSearchAlertPause;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO auth."user"(id,name,email) VALUES ('a','First','a@example.invalid'),('b','Other','b@example.invalid')`;
        yield* sql`INSERT INTO alerts.search_alert_check(id,day,status,checked_through,started_at,last_progress_at,completed_at)
          VALUES ('check','2026-11-30','complete',now(),now(),now(),now())`;
      }),
    ),
  30000,
);

beforeEach(() =>
  db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM alerts.saved_search`;
      yield* sql`UPDATE auth."user" SET discord_id=NULL,discord_app_installed=false`;
    }),
  ),
);

afterAll(() => db.dispose());

test("gates saving, enabling each alert, and Discord setup before writing", async () => {
  await expect(write("unconfirmed", draft)).rejects.toMatchObject({ status: 503 });

  for (const alerts of [{ emailAlertsEnabled: true }, { discordAlertsEnabled: true }]) {
    await expect(write("free", { ...draft, ...alerts })).rejects.toMatchObject({ status: 403 });
    await expect(write("lite", { ...draft, ...alerts })).rejects.toMatchObject({ status: 403 });
  }

  await expect(write("full", { ...draft, discordAlertsEnabled: true })).rejects.toMatchObject({
    status: 412,
  });
  expect(await db.runPromise(listSavedSearches("a"))).toEqual([]);
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE auth."user" SET discord_id='private-fixture',discord_app_installed=true WHERE id='a'`;
    }),
  );
  expect(await db.runPromise(savedSearchDiscordReady("a"))).toBe(true);
  expect(await db.runPromise(savedSearchDiscordReady("b"))).toBe(false);
  const { id } = await write("full", { ...draft, discordAlertsEnabled: true });
  expect(await readState(id)).toEqual([
    {
      email: false,
      discord: true,
      mv: 1,
      ev: 1,
      dv: 1,
      es: 71,
      ds: 71,
      matched: 0,
      checked: true,
      quarantined: false,
    },
  ]);
});

test("free accounts keep 1 saved search without alerts, enforce concurrent cap, and preserve downgraded searches", async () => {
  const [first, second] = await Promise.allSettled([
    write("free", { ...draft, name: "First Free" }),
    write("free", { ...draft, name: "Second Free" }),
  ]);

  const fulfilled = [first, second].filter((r) => r.status === "fulfilled");
  const rejected = [first, second].filter((r) => r.status === "rejected");
  expect(fulfilled).toHaveLength(1);
  expect(rejected).toHaveLength(1);

  const onlyId = fulfilled[0]?.status === "fulfilled" ? fulfilled[0].value.id : "";
  expect(await db.runPromise(listSavedSearches("a"))).toHaveLength(1);

  // Free user cannot create or copy a second search, nor enable alerts on their one search.
  await expect(write("free", { ...draft, name: "Extra" })).rejects.toMatchObject({ status: 403 });
  await expect(write("free", { action: "copy", id: onlyId, name: "Copy" })).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    write("free", { action: "alerts", id: onlyId, channel: "email", enabled: true }),
  ).rejects.toMatchObject({ status: 403 });

  // Free user can edit or delete and replace their one saved search.
  await write("free", { ...draft, action: "update", id: onlyId, name: "Edited Free" });
  expect((await db.runPromise(listSavedSearches("a")))[0]?.name).toBe("Edited Free");
  await write("free", { action: "delete", id: onlyId });
  expect(await db.runPromise(listSavedSearches("a"))).toEqual([]);
  const replacement = await write("free", { ...draft, name: "Replaced Free" });
  expect((await db.runPromise(listSavedSearches("a")))[0]?.id).toBe(replacement.id);

  // Downgraded user with multiple searches keeps all of them, cannot add more while over the limit.
  await write("full", { ...draft, name: "Full Second" });
  await write("full", { ...draft, name: "Full Third" });
  expect(await db.runPromise(listSavedSearches("a"))).toHaveLength(3);
  await expect(write("free", { ...draft, name: "Blocked Fourth" })).rejects.toMatchObject({
    status: 403,
  });
  expect(await db.runPromise(listSavedSearches("a"))).toHaveLength(3);
});

test("scopes every read and mutation to its verified owner and copies criteria with alerts off", async () => {
  const { id } = await write("full", { ...draft, emailAlertsEnabled: true });
  expect(await db.runPromise(listSavedSearches("b"))).toEqual([]);

  for (const command of [
    { ...draft, action: "update", id },
    { action: "copy", id, name: "Private" },
    { action: "alerts", id, channel: "email", enabled: false },
  ] as const)
    await expect(write("full", command, "b")).rejects.toMatchObject({ status: 404 });
  expect(await write("free", { action: "delete", id }, "b")).toEqual({ id });
  const copied = await write("lite", { action: "copy", id, name: "Copy" }, "a", Effect.succeed(99));
  expect(copied.id).not.toBe(id);
  const rows = await db.runPromise(listSavedSearches("a"));
  expect(rows.map((r) => r.id)).toEqual([id, copied.id]);
  expect(rows[1]).toEqual({
    id: copied.id,
    name: "Copy",
    query: draft.query,
    filters: draft.filters,
    emailAlertsEnabled: false,
    discordAlertsEnabled: false,
  });
  expect(await readState(copied.id)).toMatchObject([
    { es: 99, ds: 99, ev: 1, dv: 1, checked: false },
  ]);
  await write("unconfirmed", { action: "delete", id }, "a", unavailable);
  expect((await db.runPromise(listSavedSearches("a"))).map((r) => r.id)).toEqual([copied.id]);
});

const seedIntents = (id: string) =>
  db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO alerts.search_notification_intent
    (id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,search_match_version,channel_config_version,payload,status,claim_token,delivered_at)
    VALUES ('claimed','check',71,${id},'a','email',1,1,'{}','claimed','test-token',NULL),
    ('delivered','check',72,${id},'a','email',1,1,'{}','delivered',NULL,now()),
    ('discord','check',71,${id},'a','discord',1,1,'{}','pending',NULL,NULL)`;
      yield* sql`UPDATE alerts.saved_search SET alert_quarantined_at=now(),alert_quarantine_reason='old' WHERE id=${id}`;
    }),
  );

test("preserves cosmetic edits and atomically restarts matching and open intents after criteria edits", async () => {
  const { id } = await write("full", { ...draft, emailAlertsEnabled: true });
  await seedIntents(id);

  const rename = {
    ...draft,
    action: "update",
    id,
    name: "Renamed",
    query: " civic ",
    filters: { makes: [" HONDA", "HONDA"], sortBy: "distance" },
  } as const;

  const previous = await readState(id);
  const queued = await intents(id);
  await write("full", rename, "a", unavailable);
  expect(await readState(id)).toEqual(previous);
  expect(await intents(id)).toEqual(queued);
  const changed = { ...rename, query: "accord" };
  await expect(write("full", changed, "a", unavailable)).rejects.toMatchObject({ status: 503 });
  expect(await readState(id)).toEqual(previous);
  expect(await intents(id)).toEqual(queued);
  await write("full", changed, "a", Effect.succeed(91));
  expect(await readState(id)).toEqual([
    {
      email: true,
      discord: false,
      mv: 2,
      ev: 1,
      dv: 1,
      es: 91,
      ds: 91,
      matched: 91,
      checked: true,
      quarantined: false,
    },
  ]);
  expect(await intents(id)).toEqual([
    {
      id: "claimed",
      status: "cancelled",
      last_error: "saved_search_settings_changed",
      claim_token: null,
    },
    { id: "delivered", status: "delivered", last_error: null, claim_token: null },
    {
      id: "discord",
      status: "cancelled",
      last_error: "saved_search_settings_changed",
      claim_token: null,
    },
  ]);
});

test("downgraded owners can stop one channel without touching delivered or other channels", async () => {
  const { id } = await write("full", { ...draft, emailAlertsEnabled: true });
  await seedIntents(id);
  await write(
    "unconfirmed",
    { action: "alerts", id, channel: "email", enabled: false },
    "a",
    unavailable,
  );
  expect(await readState(id)).toMatchObject([{ email: false, ev: 2, es: 71, dv: 1, mv: 1 }]);
  expect(await intents(id)).toEqual([
    { id: "claimed", status: "cancelled", last_error: "alert_channel_disabled", claim_token: null },
    { id: "delivered", status: "delivered", last_error: null, claim_token: null },
    { id: "discord", status: "pending", last_error: null, claim_token: null },
  ]);
  await expect(
    write("lite", { action: "alerts", id, channel: "email", enabled: true }),
  ).rejects.toMatchObject({ status: 403 });
  await write(
    "full",
    { action: "alerts", id, channel: "email", enabled: true },
    "a",
    Effect.succeed(99),
  );
  expect(await readState(id)).toMatchObject([{ email: true, ev: 3, es: 99, dv: 1, mv: 1 }]);
  await write("free", { action: "delete", id });
  expect(await intents(id)).toEqual([]);
});

test("a paused alert is forgotten only when its channel is set, its target is removed or its search is deleted", async () => {
  const { id } = await write("free", draft);

  const pause = () =>
    db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE alerts.saved_search
          SET email_alerts_paused_for_billing=true,discord_alerts_paused_for_billing=true WHERE id=${id}`;
      }),
    );

  const paused = () =>
    db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        return yield* sql`SELECT email_alerts_paused_for_billing AS email,
          discord_alerts_paused_for_billing AS discord FROM alerts.saved_search`;
      }),
    );

  const edit = { ...draft, action: "update", id } as const;
  await pause();
  await write("free", { ...edit, name: "New name" });
  expect(await paused()).toEqual([{ email: true, discord: true }]);
  await write("free", { ...edit, emailAlertsEnabled: false });
  expect(await paused()).toEqual([{ email: false, discord: true }]);
  await pause();
  await write("free", { ...edit, discordAlertsEnabled: false });
  expect(await paused()).toEqual([{ email: true, discord: false }]);
  await pause();
  await write("free", { ...edit, query: "accord", filters: { makes: ["HONDA"], minYear: 2004 } });
  expect(await paused()).toEqual([{ email: true, discord: true }]);
  await write("free", { ...edit, query: "", filters: {} });
  expect(await paused()).toEqual([{ email: false, discord: false }]);
  await write("free", edit);
  expect(await paused()).toEqual([{ email: false, discord: false }]);

  for (const channel of ["email", "discord"] as const) {
    await pause();
    await write("free", { action: "alerts", id, channel, enabled: false });
    expect(await paused()).toEqual([
      { email: channel !== "email", discord: channel !== "discord" },
    ]);
  }

  await write("free", { action: "delete", id });
  expect(await paused()).toEqual([]);
});

test("unreadable imported filters remain visible and can be repaired without copying a broader query", async () => {
  const { id } = await write("full", draft);
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE alerts.saved_search SET filters='invalid private fixture' WHERE id=${id}`;
    }),
  );
  expect((await db.runPromise(listSavedSearches("a")))[0]?.filters).toEqual({});
  await expect(write("full", { action: "copy", id, name: "No copy" })).rejects.toMatchObject({
    status: 409,
  });
  await write("full", { ...draft, action: "update", id });
  expect(await readState(id)).toMatchObject([{ mv: 2, es: 71, ds: 71, matched: 71 }]);
  expect((await db.runPromise(listSavedSearches("a")))[0]?.filters).toEqual(draft.filters);
});

test("an intent update failure rolls back the search edit, versions, and cursors", async () => {
  const { id } = await write("full", { ...draft, emailAlertsEnabled: true });
  await seedIntents(id);
  const previous = await readState(id);
  const saved = await db.runPromise(listSavedSearches("a"));
  const pending = await intents(id);
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE alerts.search_notification_intent ADD CONSTRAINT fixture_reject_cancel CHECK (status <> 'cancelled')`;
    }),
  );

  try {
    await expect(
      write("full", { ...draft, action: "update", id, query: "accord" }, "a", Effect.succeed(98)),
    ).rejects.toThrow();
    expect(await readState(id)).toEqual(previous);
    expect(await db.runPromise(listSavedSearches("a"))).toEqual(saved);
    expect(await intents(id)).toEqual(pending);
  } finally {
    await db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`ALTER TABLE alerts.search_notification_intent DROP CONSTRAINT fixture_reject_cancel`;
      }),
    );
  }
});

const once = (tier: Tier, requestId: string, over = {}, user = "a") =>
  db.runPromise(
    saveSearchOnce(
      user,
      tier,
      {
        action: "save_once",
        requestId,
        name: "Find a Honda",
        query: "civic",
        filters: { makes: ["HONDA"], sortBy: "newest" },
        ...over,
      },
      current,
    ),
  );

test("saving once keeps one copy, whoever asks again, and never turns on alerts", async () => {
  const first = crypto.randomUUID();
  expect(await once("full", first)).toEqual({
    outcome: "saved",
    id: first,
    name: "Find a Honda",
    tier: "full",
  });
  // The same request again, after an answer that never arrived.
  expect(await once("full", first)).toEqual({
    outcome: "saved",
    id: first,
    name: "Find a Honda",
    tier: "full",
  });

  // The same search from another tab, under another name, order and sort.
  expect(
    await once("full", crypto.randomUUID(), {
      name: "Another name",
      query: " civic ",
      filters: { makes: ["HONDA", "HONDA"], sortBy: "distance" },
    }),
  ).toEqual({ outcome: "already_saved", id: first, name: "Find a Honda", tier: "full" });

  const rows = await db.runPromise(listSavedSearches("a"));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ emailAlertsEnabled: false, discordAlertsEnabled: false });

  const other = crypto.randomUUID();
  expect(await once("full", other, { query: "accord" })).toMatchObject({ outcome: "saved" });
});

test("a free account's one search is neither replaced nor doubled", async () => {
  const ids = [crypto.randomUUID(), crypto.randomUUID()];

  const both = await Promise.all([
    once("free", ids[0] ?? ""),
    once("free", ids[1] ?? "", { query: "accord" }),
  ]);

  expect(both.map(({ outcome }) => outcome).toSorted()).toEqual(["limit", "saved"]);
  expect(await db.runPromise(listSavedSearches("a"))).toHaveLength(1);
});

test("the same search is recognised before the free limit is", async () => {
  const id = crypto.randomUUID();
  await once("free", id);
  expect(await once("free", crypto.randomUUID())).toMatchObject({ outcome: "already_saved", id });
});

test("an unconfirmed plan or someone else's request id saves nothing", async () => {
  await expect(once("unconfirmed", crypto.randomUUID())).rejects.toMatchObject({ status: 503 });

  const taken = crypto.randomUUID();
  await once("free", taken);
  await expect(once("free", taken, {}, "b")).rejects.toMatchObject({ status: 409 });
  expect(await db.runPromise(listSavedSearches("b"))).toEqual([]);
});

test("enforces an alert target on create, update, copy, and alert toggle without altering existing rows", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE auth."user" SET discord_id='private-fixture',discord_app_installed=true WHERE id='a'`;
    }),
  );

  const expectedMessage = "Add a car first, so we know what to alert you about.";
  const emptyFilters = { yardTypes: ["self_service"], sortBy: "newest" } as const;

  // Empty / yard-type-only / sort-only searches cannot be created with alerts on.
  for (const alerts of [{ emailAlertsEnabled: true }, { discordAlertsEnabled: true }]) {
    await expect(
      write("full", {
        action: "create",
        name: "Pontiac G6",
        query: "",
        filters: emptyFilters,
        ...alerts,
      }),
    ).rejects.toMatchObject({ status: 400, message: expectedMessage });
  }

  // Saving the empty search with alerts off is allowed.
  const emptySaved = await write("full", {
    action: "create",
    name: "All self-service",
    query: "",
    filters: emptyFilters,
    emailAlertsEnabled: false,
    discordAlertsEnabled: false,
  });

  // Turning alerts on via toggle is rejected.
  for (const channel of ["email", "discord"] as const) {
    await expect(
      write("full", { action: "alerts", id: emptySaved.id, channel, enabled: true }),
    ).rejects.toMatchObject({ status: 400, message: expectedMessage });
  }

  // Copying an empty search keeps alerts off.
  const emptyCopy = await write("full", {
    action: "copy",
    id: emptySaved.id,
    name: "All self-service (copy)",
  });

  expect(await readState(emptyCopy.id)).toMatchObject([{ email: false, discord: false }]);

  // VIN-pattern-only searches (and VIN + years) are real searches and keep working with alerts.
  const vinOnly = await write("full", {
    action: "create",
    name: "Volvo VIN",
    query: "",
    filters: { vinPattern: "YV4C*85**********" },
    emailAlertsEnabled: true,
  });

  expect(await readState(vinOnly.id)).toMatchObject([{ email: true, discord: false }]);

  const vinWithYears = await write("full", {
    action: "create",
    name: "Pontiac VIN years",
    query: "",
    filters: { vinPattern: "1G2ZG558*64******", minYear: 2006, maxYear: 2008 },
    emailAlertsEnabled: true,
  });

  expect(await readState(vinWithYears.id)).toMatchObject([{ email: true, discord: false }]);

  // Clearing criteria on an alerted search via update is rejected and leaves the row untouched.
  await expect(
    write("full", {
      action: "update",
      id: vinOnly.id,
      name: "Volvo VIN",
      query: "",
      filters: emptyFilters,
    }),
  ).rejects.toMatchObject({ status: 400, message: expectedMessage });
  expect(
    (await db.runPromise(listSavedSearches("a"))).find((r) => r.id === vinOnly.id)?.filters,
  ).toMatchObject({ vinPattern: "YV4C*85**********" });

  // An existing pre-rule-2 row with alerts enabled and empty criteria is never modified or deleted
  // automatically, can turn alerts off via toggle or update, or add a car via update, but cannot
  // save an update that keeps alerts on without a car.
  const legacyId = "legacy-empty-alert";
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO alerts.saved_search
        (id,user_id,name,query,filters,email_alerts_enabled,discord_alerts_enabled,email_start_sequence,discord_start_sequence)
        VALUES (${legacyId},'a','Pontiac G6','',${JSON.stringify(emptyFilters)},true,false,71,71)`;
    }),
  );

  expect(
    (await db.runPromise(listSavedSearches("a"))).find((r) => r.id === legacyId),
  ).toMatchObject({ id: legacyId, emailAlertsEnabled: true, query: "" });

  await expect(
    write("full", {
      action: "update",
      id: legacyId,
      name: "Still empty",
      query: "",
      filters: emptyFilters,
    }),
  ).rejects.toMatchObject({ status: 400, message: expectedMessage });

  // Turning off via alert toggle succeeds even for unconfirmed plan.
  await write("unconfirmed", {
    action: "alerts",
    id: legacyId,
    channel: "email",
    enabled: false,
  });
  expect(await readState(legacyId)).toMatchObject([{ email: false, discord: false }]);

  // Re-seeding alert on to verify update with emailAlertsEnabled: false also succeeds.
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE alerts.saved_search SET email_alerts_enabled=true WHERE id=${legacyId}`;
    }),
  );
  await write("full", {
    action: "update",
    id: legacyId,
    name: "Turned off",
    query: "",
    filters: emptyFilters,
    emailAlertsEnabled: false,
  });
  expect(await readState(legacyId)).toMatchObject([{ email: false, discord: false }]);

  // Adding a real car via update with alerts on succeeds.
  await write("full", {
    action: "update",
    id: legacyId,
    name: "Pontiac G6",
    query: "Pontiac G6",
    filters: emptyFilters,
    emailAlertsEnabled: true,
  });
  expect(await readState(legacyId)).toMatchObject([{ email: true, discord: false }]);
});
