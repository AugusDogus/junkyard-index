import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect, ManagedRuntime, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { captureInboxGroup } from "../../alert-inbox/capture.ts";
import { createAlertHandoff } from "../../migrations/alert-handoff.ts";
import { createAlertInbox } from "../../migrations/alert-inbox.ts";
import { createAlertPreferences } from "../../migrations/alert-preferences.ts";
import { createAuth } from "../../migrations/auth.ts";
import { createCrawlerPublication } from "../../migrations/crawler-publication.ts";
import { createInventory } from "../../migrations/inventory.ts";
import { addPublicationClock } from "../../migrations/publication-clock.ts";
import { addSavedSearchAlertPause } from "../../migrations/saved-search-alert-pause.ts";
import { createSearchVisibility } from "../../migrations/search-visibility.ts";
import { createSearch } from "../../migrations/search.ts";
import { createSourceCensus } from "../../migrations/source-census.ts";
import { createStripeBilling } from "../../migrations/stripe.ts";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { mutateSavedSearch, SavedSearchProblem } from "./store.ts";

const USER_ID = "user-entitlement-1";
const DIGEST_FULL = "a".repeat(64);
const DIGEST_LITE = "b".repeat(64);
const DIGEST_NONE = "c".repeat(64);
const T0 = Date.parse("2026-12-22T18:00:00.000Z");

type PlanState = "active-full" | "active-lite" | "none" | "expired-full";

type Act =
  | { readonly op: "enqueue_intent" }
  | { readonly op: "capture_email" }
  | { readonly op: "downgrade_none" }
  | { readonly op: "downgrade_lite" }
  | { readonly op: "expire_paid_until" }
  | { readonly op: "disable_email" }
  | { readonly op: "delete_search" }
  | { readonly op: "advance_day" };

const ReplySchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("enqueue_intent"),
    enqueued: Schema.Boolean,
    seq: Schema.Number,
  }),
  Schema.Struct({
    op: Schema.Literal("capture_email"),
    claimed: Schema.Number,
    captured: Schema.Number,
    cancelled: Schema.Number,
    retried: Schema.Number,
  }),
  Schema.Struct({
    op: Schema.Literal("plan_change"),
    plan: Schema.Literals(["active-full", "active-lite", "none", "expired-full"]),
  }),
  Schema.Struct({
    op: Schema.Literal("mutate"),
    action: Schema.Literals(["disable_email", "delete_search"]),
    ok: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("advance_day"),
    nowMs: Schema.Number,
  }),
]);

type Reply = typeof ReplySchema.Type;

const decodeReply = Schema.decodeUnknownOption(ReplySchema);

interface Snap {
  readonly plan: PlanState;
  readonly searchDeleted: boolean;
  readonly emailEnabled: boolean;
  readonly receiptCount: number;
  readonly cancelledEntitlementCount: number;
  readonly pendingIntents: number;
}

interface State {
  revoked: boolean;
  searchDisabledOrDeleted: boolean;
}

interface EntitlementHarness {
  readonly run: <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) => Promise<A>;
  searchId: string;
  plan: PlanState;
  searchDeleted: boolean;
  emailEnabled: boolean;
  nowMs: number;
  pubSeq: number;
  checkSeq: number;
  intentSeq: number;
}

let sharedRt: ManagedRuntime.ManagedRuntime<SqlClient.SqlClient, unknown> | null = null;
let schemaReady = false;

async function getRuntime(): Promise<ManagedRuntime.ManagedRuntime<SqlClient.SqlClient, unknown>> {
  if (!sharedRt) {
    sharedRt = ManagedRuntime.make(PgliteClient.layer());
  }

  if (!schemaReady) {
    await sharedRt.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createAuth;
        yield* createInventory;
        yield* createSearch;
        yield* createYardPoints;
        yield* createCrawlerPublication;
        yield* addPublicationClock;
        yield* createSourceCensus;
        yield* createSearchVisibility;
        yield* sql`CREATE SCHEMA IF NOT EXISTS billing`;
        yield* createStripeBilling;
        yield* createAlertPreferences;
        yield* addSavedSearchAlertPause;
        yield* createAlertHandoff;
        yield* createAlertInbox;
      }),
    );
    schemaReady = true;
  }

  return sharedRt;
}

function makeRenderAlertPayload(searchId: string, seq: number): string {
  return JSON.stringify({
    searchId,
    searchName: "Ford F-150",
    searchUrl: "https://junkyardindex.com/search?q=F-150",
    query: "F-150",
    match: {
      count: 1,
      previewVehicles: [
        {
          id: `v-${seq}`,
          vin: `1FTFW1ET0DFC${String(seq).padStart(5, "0")}`,
          year: 2013,
          make: "Ford",
          model: "F-150",
          color: "Blue",
          stockNumber: String(1000 + seq),
          source: "pyp",
          locationCode: "Y1",
          locationName: "Yard One",
          locationCity: "Austin",
          state: "Texas",
          stateAbbr: "TX",
          lat: 30.2,
          lng: -97.7,
          distance: null,
          row: "12",
          space: "4",
          section: "",
          imageUrl: null,
          detailsUrl: `https://parts.example.invalid/v-${seq}`,
          partsUrl: "",
          pricesUrl: "",
          availableDate: "2026-12-22",
        },
      ],
    },
  });
}

// Only a refusal the store expects counts as "not done". Anything else, such as a
// missing column, must fail the run.
const succeeds = <A, E, R>(mutation: Effect.Effect<A, E | SavedSearchProblem, R>) =>
  mutation.pipe(
    Effect.as(true),
    Effect.catchIf(Schema.is(SavedSearchProblem), () => Effect.succeed(false)),
  );

async function applyAction(h: EntitlementHarness, action: Act): Promise<Reply> {
  if (action.op === "advance_day") {
    h.nowMs += 25 * 60 * 60 * 1000;

    return { op: "advance_day", nowMs: h.nowMs };
  }

  if (action.op === "enqueue_intent") {
    h.pubSeq += 1;
    h.checkSeq += 1;
    h.intentSeq += 1;
    const seq = h.pubSeq;
    const checkId = `chk-${h.checkSeq}`;
    const intentId = `int-${h.intentSeq}`;
    const dayStr = new Date(h.nowMs).toISOString().slice(0, 10);
    const at = new Date(h.nowMs - 60_000).toISOString();
    const payload = makeRenderAlertPayload(h.searchId, seq);

    const inserted = await h.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const [ss] = yield* sql<{ mv: number; ev: number }>`SELECT
          search_match_version AS mv, email_config_version AS ev
          FROM alerts.saved_search WHERE id = ${h.searchId}`;

        if (!ss) return false;

        yield* sql`INSERT INTO alerts.inbox_check(id, day, status, last_progress_at, checked_through, publication_sequence)
          VALUES (${checkId}, ${dayStr}, 'complete', ${at}::timestamptz, ${at}::timestamptz, ${seq})
          ON CONFLICT (day) DO UPDATE SET status='complete', last_progress_at=${at}::timestamptz, publication_sequence=${seq}`;

        const [chk] = yield* sql<{
          id: string;
        }>`SELECT id FROM alerts.inbox_check WHERE day = ${dayStr}`;

        if (!chk) return false;

        yield* sql`INSERT INTO alerts.inbox_intent(
          id, alert_check_id, saved_search_id, user_id, publication_sequence,
          channel, search_match_version, channel_config_version, payload, created_at
        ) VALUES (
          ${intentId}, ${chk.id}, ${h.searchId}, ${USER_ID}, ${seq},
          'email', ${ss.mv}, ${ss.ev}, ${payload}, ${at}::timestamptz
        ) ON CONFLICT DO NOTHING`;

        return true;
      }),
    );

    return { op: "enqueue_intent", enqueued: inserted, seq };
  }

  if (action.op === "capture_email") {
    const counts = await h.run(captureInboxGroup("email", h.nowMs));

    return { op: "capture_email", ...counts };
  }

  if (action.op === "downgrade_none") {
    h.plan = "none";
    const at = new Date(h.nowMs - 1_000).toISOString();
    await h.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE billing.stripe_customer
          SET overview = 'none', subscription = NULL, paid_until = NULL,
              digest = ${DIGEST_NONE}, synced_at = ${at}::timestamptz
          WHERE user_id = ${USER_ID}`;
      }),
    );

    return { op: "plan_change", plan: "none" };
  }

  if (action.op === "downgrade_lite") {
    h.plan = "active-lite";
    const at = new Date(h.nowMs - 1_000).toISOString();
    const until = new Date(h.nowMs + 30 * 24 * 60 * 60 * 1000).toISOString();
    await h.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE billing.stripe_customer
          SET overview = 'active-lite', subscription = '{"status":"active"}'::jsonb,
              paid_until = ${until}::timestamptz, digest = ${DIGEST_LITE}, synced_at = ${at}::timestamptz
          WHERE user_id = ${USER_ID}`;
      }),
    );

    return { op: "plan_change", plan: "active-lite" };
  }

  if (action.op === "expire_paid_until") {
    h.plan = "expired-full";
    const expiredAt = new Date(h.nowMs - 60_000).toISOString();
    const syncedAt = new Date(h.nowMs - 120_000).toISOString();
    await h.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE billing.stripe_customer
          SET overview = 'active-full', subscription = '{"status":"active"}'::jsonb,
              paid_until = ${expiredAt}::timestamptz, digest = ${DIGEST_FULL}, synced_at = ${syncedAt}::timestamptz
          WHERE user_id = ${USER_ID}`;
      }),
    );

    return { op: "plan_change", plan: "expired-full" };
  }

  if (action.op === "disable_email") {
    const ok = await h.run(
      succeeds(
        mutateSavedSearch(
          USER_ID,
          "full",
          { action: "alerts", id: h.searchId, channel: "email", enabled: false },
          Effect.succeed(h.pubSeq),
        ),
      ),
    );

    if (ok) h.emailEnabled = false;

    return { op: "mutate", action: "disable_email", ok };
  }

  const ok = await h.run(
    succeeds(
      mutateSavedSearch(
        USER_ID,
        "free",
        { action: "delete", id: h.searchId },
        Effect.succeed(h.pubSeq),
      ),
    ),
  );

  if (ok) {
    h.searchDeleted = true;
    h.emailEnabled = false;
  }

  return { op: "mutate", action: "delete_search", ok };
}

const entitlementHost = host<EntitlementHarness, Act, Reply, Snap>({
  async open() {
    const rt = await getRuntime();
    const run = <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) => rt.runPromise(eff);

    const searchId = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`TRUNCATE alerts.inbox_receipt, alerts.inbox_delivery, alerts.inbox_state,
          alerts.inbox_attempt_member, alerts.inbox_attempt, alerts.inbox_intent,
          alerts.inbox_check, alerts.saved_search, billing.stripe_customer,
          inventory.search_visibility, auth."user" CASCADE`;

        yield* sql`INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
          VALUES (${USER_ID}, 'Alert Tester', 'alerts@example.invalid', true, now(), now())`;

        const syncedAt = new Date(T0 - 60_000).toISOString();
        const paidUntil = new Date(T0 + 30 * 24 * 60 * 60 * 1000).toISOString();

        yield* sql`INSERT INTO billing.stripe_customer(
          user_id, customer_id, live, overview, subscription, paid_until, digest, synced_at
        ) VALUES (
          ${USER_ID}, 'cus_test_entitlement', true, 'active-full',
          '{"status":"active"}'::jsonb, ${paidUntil}::timestamptz, ${DIGEST_FULL}, ${syncedAt}::timestamptz
        )`;

        const visPublications = JSON.stringify([{ source: "pyp", publishedAt: T0 - 30_000 }]);
        yield* sql`INSERT INTO inventory.search_visibility(singleton, captured_at, owner_hidden, publications)
          VALUES (true, ${T0 - 30_000}, '[]'::jsonb, ${visPublications}::jsonb)`;

        const created = yield* mutateSavedSearch(
          USER_ID,
          "full",
          {
            action: "create",
            name: "F-150 Watch",
            query: "F-150",
            filters: { makes: ["FORD"] },
            emailAlertsEnabled: true,
          },
          Effect.succeed(10),
        );

        return created.id;
      }),
    );

    return {
      run,
      searchId,
      plan: "active-full",
      searchDeleted: false,
      emailEnabled: true,
      nowMs: T0,
      pubSeq: 10,
      checkSeq: 0,
      intentSeq: 0,
    };
  },
  act: applyAction,
  round: (h, actions) => Promise.all(actions.map((a) => applyAction(h, a))),
  async observe(h): Promise<Snap> {
    const counts = await h.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const [row] = yield* Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              receipts: Schema.Int,
              cancelled_entitlement: Schema.Int,
              pending: Schema.Int,
            }),
          ),
        )(
          yield* sql`SELECT
            (SELECT count(*)::int FROM alerts.inbox_receipt) AS receipts,
            (SELECT count(*)::int FROM alerts.inbox_state WHERE status = 'cancelled' AND reason = 'alert_entitlement_missing') AS cancelled_entitlement,
            (SELECT count(*)::int FROM alerts.inbox_queue WHERE status IN ('pending', 'retry')) AS pending`,
        );

        return row ?? { receipts: 0, cancelled_entitlement: 0, pending: 0 };
      }),
    );

    return {
      plan: h.plan,
      searchDeleted: h.searchDeleted,
      emailEnabled: h.emailEnabled,
      receiptCount: counts.receipts,
      cancelledEntitlementCount: counts.cancelled_entitlement,
      pendingIntents: counts.pending,
    };
  },
});

export default test<Act, State, { inbox: typeof entitlementHost }>({
  id: "saved-search-alert-entitlement",
  maxSteps: 14,
  concurrency: 2,
  hosts: { inbox: entitlementHost },
  state: () => ({
    revoked: false,
    searchDisabledOrDeleted: false,
  }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.inbox;

    const out: Choice<Act>[] = [
      choice<Act>({ op: "capture_email" }, 4),
      choice<Act>({ op: "advance_day" }, 2),
    ];

    if (!snap.searchDeleted) {
      out.push(choice<Act>({ op: "enqueue_intent" }, 4));

      if (snap.emailEnabled) out.push(choice<Act>({ op: "disable_email" }, 1));
      out.push(choice<Act>({ op: "delete_search" }, 1));
    }

    if (snap.plan === "active-full") {
      out.push(choice<Act>({ op: "downgrade_none" }, 2));
      out.push(choice<Act>({ op: "downgrade_lite" }, 2));
      out.push(choice<Act>({ op: "expire_paid_until" }, 2));
    }

    return out;
  },
  act(w, a) {
    w.hosts.inbox.send(a);
  },
  reply(w, _sent, rawReply) {
    const decoded = decodeReply(rawReply);

    if (Option.isNone(decoded)) return;
    const r = decoded.value;

    if (r.op === "plan_change" && r.plan !== "active-full") {
      w.state.revoked = true;
    } else if (r.op === "mutate" && r.ok) {
      w.state.searchDisabledOrDeleted = true;
    } else if (r.op === "capture_email" && r.captured > 0) {
      assert(
        !w.state.revoked,
        "no-receipt-after-entitlement-revoked",
        "captureInboxGroup wrote an inbox_receipt after alert entitlement was revoked",
      );
      assert(
        !w.state.searchDisabledOrDeleted,
        "no-receipt-after-channel-disabled-or-deleted",
        "captureInboxGroup wrote an inbox_receipt after channel disabled or search deleted",
      );
    }
  },
  check(w) {
    const snap = w.snapshots.inbox;

    if (snap.plan !== "active-full") w.collect("entitlement-revoked");

    if (snap.searchDeleted || !snap.emailEnabled) w.collect("channel-stopped");

    if (snap.receiptCount > 0) w.collect("delivered-while-full");

    if (snap.cancelledEntitlementCount > 0) w.collect("cancelled-missing-entitlement");
  },
});
