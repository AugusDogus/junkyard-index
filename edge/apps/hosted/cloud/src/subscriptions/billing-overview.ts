import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { Config, Effect, Option, Redacted, Schema } from "effect";

export const sandboxBillingKey = "PARALLEL_POLAR_SANDBOX_READ";
export const sandboxBilling = Config.option(Config.Redacted(sandboxBillingKey));

const Catalog = Schema.Struct({
  token: Schema.NonEmptyString,
  liteMonthly: Schema.NonEmptyString,
  liteAnnual: Schema.NonEmptyString,
  fullMonthly: Schema.NonEmptyString,
  fullAnnual: Schema.NonEmptyString,
  legacyFull: Schema.optional(Schema.NonEmptyString),
  production: Schema.optional(Schema.Boolean),
});

const polarBase = (catalog: typeof Catalog.Type) =>
  catalog.production ? "https://api.polar.sh" : "https://sandbox-api.polar.sh";

const customer = Schema.Struct({
  active_subscriptions: Schema.Array(Schema.Struct({ product_id: Schema.NonEmptyString })),
});

const subscriptions = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ product_id: Schema.NonEmptyString, status: Schema.NonEmptyString }),
  ),
  pagination: Schema.Struct({ max_page: Schema.Natural }),
});

export type BillingOverview =
  | "stripe-checkout"
  | "checkout-paused"
  | "none"
  | "active-lite"
  | "active-full"
  | "needs_attention"
  | "unavailable";

class BillingUnavailable extends Schema.TaggedError<BillingUnavailable>()(
  "BillingUnavailable",
  {},
) {}

export const readBillingOverview = Effect.fnUntraced(function* (
  userId: string,
  secret: Redacted.Redacted<string>,
  read: (url: URL, init: RequestInit) => Promise<Response> = fetch,
  checkout?: { readonly stripeLive: boolean },
): Effect.fn.Return<BillingOverview, BillingUnavailable | Schema.SchemaError> {
  const catalog = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Catalog))(
    Redacted.value(secret),
  );

  if (checkout && checkout.stripeLive !== (catalog.production ?? false)) return "unavailable";

  const full = [
    catalog.fullMonthly,
    catalog.fullAnnual,
    ...(catalog.legacyFull ? [catalog.legacyFull] : []),
  ];

  const ids = [...full, catalog.liteMonthly, catalog.liteAnnual];

  if (new Set(ids).size !== ids.length) return yield* new BillingUnavailable();

  const baseUrl = polarBase(catalog);

  const get = (path: string, allowNotFound = false) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await read(new URL(path, baseUrl), {
          headers: { authorization: "Bearer " + catalog.token },
          redirect: "manual",
          signal,
        });

        if (allowNotFound && response.status === 404) {
          // A first-time Polar user can browse plans without a customer record.
          // Switching providers still requires a verified absence and a checkout search.
          if (!checkout) return undefined;
          if (
            Schema.is(Schema.Struct({ error: Schema.Literal("ResourceNotFound") }))(
              await response.json(),
            )
          )
            return { active_subscriptions: [] };
        }

        if (!response.ok) throw new BillingUnavailable();

        return response.json();
      },
      catch: () => new BillingUnavailable(),
    });

  const rawState = yield* get(
    "/v1/customers/external/" + encodeURIComponent(userId) + "/state",
    true,
  );

  if (rawState === undefined) return "none";

  const state = yield* Schema.decodeUnknownEffect(customer)(rawState);

  if (state.active_subscriptions.some((s) => !ids.includes(s.product_id))) return "unavailable";

  if (state.active_subscriptions.some((s) => full.includes(s.product_id))) return "active-full";

  if (state.active_subscriptions.length) return "active-lite";

  const params = new URLSearchParams({ external_customer_id: userId, limit: "100" });

  for (const id of ids) params.append("product_id", id);

  if (checkout) {
    const open = new URLSearchParams(params);
    open.append("status", "open");
    open.append("status", "confirmed");

    const checkouts = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ items: Schema.Array(Schema.Unknown) }),
    )(yield* get("/v1/checkouts/?" + open));

    if (checkouts.items.length) return "unavailable";
  }

  let attention = false;

  for (let page = 1; ; page++) {
    params.set("page", String(page));

    const data = yield* Schema.decodeUnknownEffect(subscriptions)(
      yield* get("/v1/subscriptions/?" + params),
    );

    for (const item of data.items) {
      if (!ids.includes(item.product_id)) continue;

      if (["active", "incomplete", "past_due", "trialing"].includes(item.status)) attention = true;
      else if (!["canceled", "incomplete_expired", "unpaid"].includes(item.status))
        return "unavailable";
    }

    if (page >= data.pagination.max_page) break;
  }

  return attention ? "needs_attention" : "none";
});

const OVERVIEW_CACHE_TTL_MS = 60_000;
const OVERVIEW_CACHE_MAX_ENTRIES = 1_000;

const overviewCache = new Map<
  string,
  { readonly value: BillingOverview; readonly expiresAt: number }
>();

function invalidateBillingOverviewCache(userId: string): void {
  overviewCache.delete(userId);
}

export const polarOverview = (userId: string, checkout?: { readonly stripeLive: boolean }) =>
  Effect.gen(function* () {
    const now = Date.now();
    const cached = overviewCache.get(userId);

    if (!checkout && cached && cached.expiresAt > now) return cached.value;

    const secret = yield* sandboxBilling;

    if (Option.isNone(secret)) return "unavailable" as const;

    const value = yield* readBillingOverview(userId, secret.value, fetch, checkout).pipe(
      Effect.timeout("5 seconds"),
      Effect.catch(() => Effect.succeed("unavailable" as const)),
    );

    if (!checkout && value !== "unavailable") {
      if (overviewCache.size >= OVERVIEW_CACHE_MAX_ENTRIES) overviewCache.clear();
      overviewCache.set(userId, { value, expiresAt: now + OVERVIEW_CACHE_TTL_MS });
    }

    return value;
  });

const CheckoutResponse = Schema.Struct({ url: Schema.NonEmptyString });
const PortalResponse = Schema.Struct({ customer_portal_url: Schema.NonEmptyString });

const OpenCheckouts = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      url: Schema.NonEmptyString,
      status: Schema.NonEmptyString,
      product_id: Schema.NullOr(Schema.NonEmptyString),
    }),
  ),
});

export const createBillingCheckout = Effect.fnUntraced(function* (
  user: { readonly id: string; readonly email: string },
  plan: { readonly tier: "lite" | "full"; readonly interval: "monthly" | "annual" },
  read: (url: URL, init: RequestInit) => Promise<Response> = fetch,
) {
  const secret = yield* sandboxBilling;

  if (Option.isNone(secret)) return null;

  const catalog = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Catalog))(
    Redacted.value(secret.value),
  ).pipe(Effect.option);

  if (Option.isNone(catalog)) return null;

  invalidateBillingOverviewCache(user.id);

  // Prevent duplicate subscriptions: only users with no active/recoverable plan can start checkout.
  const current = yield* readBillingOverview(user.id, secret.value, read).pipe(
    Effect.timeout("5 seconds"),
    Effect.catch(() => Effect.succeed("unavailable" as const)),
  );

  if (current !== "none") return null;

  const productId =
    plan.tier === "full"
      ? plan.interval === "annual"
        ? catalog.value.fullAnnual
        : catalog.value.fullMonthly
      : plan.interval === "annual"
        ? catalog.value.liteAnnual
        : catalog.value.liteMonthly;

  const baseUrl = polarBase(catalog.value);

  // Reuse an existing open Polar checkout for the same product if present.
  const openList = yield* Effect.tryPromise({
    try: async (signal) => {
      const params = new URLSearchParams({
        external_customer_id: user.id,
        product_id: productId,
        status: "open",
        limit: "10",
      });

      const res = await read(new URL("/v1/checkouts/?" + params, baseUrl), {
        headers: { authorization: "Bearer " + catalog.value.token },
        redirect: "manual",
        signal,
      });

      if (!res.ok) return null;

      return res.json();
    },
    catch: () => new BillingUnavailable(),
  }).pipe(Effect.timeout("5 seconds"), Effect.option);

  if (Option.isSome(openList) && openList.value !== null) {
    const parsed = Schema.decodeUnknownOption(OpenCheckouts)(openList.value);

    if (Option.isSome(parsed)) {
      const reusable = parsed.value.items.find(
        (item) => item.status === "open" && item.product_id === productId,
      );

      if (reusable) return reusable.url;
    }
  }

  const returnParams = new URLSearchParams({ tier: plan.tier, interval: plan.interval });

  const response = yield* Effect.tryPromise({
    try: async (signal) => {
      const res = await read(new URL("/v1/checkouts/", baseUrl), {
        method: "POST",
        headers: {
          authorization: "Bearer " + catalog.value.token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          products: [productId],
          external_customer_id: user.id,
          customer_email: user.email,
          success_url: "https://junkyardindex.com/api/billing/checkout-return",
          return_url: "https://junkyardindex.com/subscribe?" + returnParams,
          metadata: {
            terms_version: AuthPage.termsVersion,
            terms_accepted_at: new Date().toISOString(),
          },
        }),
        redirect: "manual",
        signal,
      });

      if (!res.ok) throw new BillingUnavailable();

      return res.json();
    },
    catch: () => new BillingUnavailable(),
  }).pipe(Effect.timeout("10 seconds"), Effect.option);

  if (Option.isNone(response)) return null;

  const decoded = yield* Schema.decodeUnknownEffect(CheckoutResponse)(response.value).pipe(
    Effect.option,
  );

  return Option.isSome(decoded) ? decoded.value.url : null;
});

export const revokePolarSubscriptionsForDeletion = Effect.fnUntraced(function* (
  userId: string,
  read: (url: URL, init: RequestInit) => Promise<Response> = fetch,
) {
  const secret = yield* sandboxBilling;

  if (Option.isNone(secret)) return true;

  const catalog = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Catalog))(
    Redacted.value(secret.value),
  ).pipe(Effect.option);

  if (Option.isNone(catalog)) return false;

  const baseUrl = polarBase(catalog.value);

  const full = [
    catalog.value.fullMonthly,
    catalog.value.fullAnnual,
    ...(catalog.value.legacyFull ? [catalog.value.legacyFull] : []),
  ];

  const ids = [...full, catalog.value.liteMonthly, catalog.value.liteAnnual];

  const SubscriptionList = Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        id: Schema.NonEmptyString,
        product_id: Schema.NonEmptyString,
        status: Schema.NonEmptyString,
      }),
    ),
    pagination: Schema.Struct({ max_page: Schema.Natural }),
  });

  const params = new URLSearchParams({ external_customer_id: userId, limit: "100" });

  for (const id of ids) params.append("product_id", id);

  const toRevoke: string[] = [];

  for (let page = 1; ; page++) {
    params.set("page", String(page));

    const data = yield* Effect.tryPromise({
      try: async (signal) => {
        const res = await read(new URL("/v1/subscriptions/?" + params, baseUrl), {
          headers: { authorization: "Bearer " + catalog.value.token },
          redirect: "manual",
          signal,
        });

        if (res.status === 404) return { items: [], pagination: { max_page: 1 } };

        if (!res.ok) throw new BillingUnavailable();

        return res.json();
      },
      catch: () => new BillingUnavailable(),
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(SubscriptionList)),
      Effect.timeout("10 seconds"),
      Effect.option,
    );

    if (Option.isNone(data)) return false;

    for (const item of data.value.items) {
      if (!ids.includes(item.product_id)) continue;

      if (["active", "incomplete", "past_due", "trialing"].includes(item.status)) {
        toRevoke.push(item.id);
      }
    }

    if (page >= data.value.pagination.max_page) break;
  }

  for (const subId of toRevoke) {
    const revoked = yield* Effect.tryPromise({
      try: async (signal) => {
        const res = await read(new URL("/v1/subscriptions/" + encodeURIComponent(subId), baseUrl), {
          method: "DELETE",
          headers: { authorization: "Bearer " + catalog.value.token },
          redirect: "manual",
          signal,
        });

        if (!res.ok && res.status !== 404) throw new BillingUnavailable();
      },
      catch: () => new BillingUnavailable(),
    }).pipe(Effect.timeout("10 seconds"), Effect.option);

    if (Option.isNone(revoked)) return false;
  }

  invalidateBillingOverviewCache(userId);

  return true;
});

export const createBillingPortal = Effect.fnUntraced(function* (
  userId: string,
  read: (url: URL, init: RequestInit) => Promise<Response> = fetch,
) {
  const secret = yield* sandboxBilling;

  if (Option.isNone(secret)) return null;

  const catalog = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Catalog))(
    Redacted.value(secret.value),
  ).pipe(Effect.option);

  if (Option.isNone(catalog)) return null;

  const response = yield* Effect.tryPromise({
    try: async (signal) => {
      const res = await read(new URL("/v1/customer-sessions/", polarBase(catalog.value)), {
        method: "POST",
        headers: {
          authorization: "Bearer " + catalog.value.token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ external_customer_id: userId }),
        redirect: "manual",
        signal,
      });

      if (!res.ok) throw new BillingUnavailable();

      return res.json();
    },
    catch: () => new BillingUnavailable(),
  }).pipe(Effect.option);

  if (Option.isNone(response)) return null;

  const decoded = yield* Schema.decodeUnknownEffect(PortalResponse)(response.value).pipe(
    Effect.option,
  );

  return Option.isSome(decoded) ? decoded.value.customer_portal_url : null;
});
