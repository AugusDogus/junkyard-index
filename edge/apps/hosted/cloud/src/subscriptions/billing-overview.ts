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
): Effect.fn.Return<BillingOverview, BillingUnavailable | Schema.SchemaError> {
  const catalog = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Catalog))(
    Redacted.value(secret),
  );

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

        if (allowNotFound && response.status === 404) return null;

        if (!response.ok) throw new BillingUnavailable();

        return response.json();
      },
      catch: () => new BillingUnavailable(),
    });

  const rawState = yield* get(
    "/v1/customers/external/" + encodeURIComponent(userId) + "/state",
    true,
  );

  if (rawState === null) return "none";

  const state = yield* Schema.decodeUnknownEffect(customer)(rawState);

  if (state.active_subscriptions.some((s) => !ids.includes(s.product_id))) return "unavailable";

  if (state.active_subscriptions.some((s) => full.includes(s.product_id))) return "active-full";

  if (state.active_subscriptions.length) return "active-lite";

  const params = new URLSearchParams({ external_customer_id: userId, limit: "100" });

  for (const id of ids) params.append("product_id", id);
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

export const sandboxBillingOverview = (userId: string) =>
  sandboxBilling.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed("unavailable" as const),
        onSome: (secret) => readBillingOverview(userId, secret),
      }),
    ),
    Effect.timeout("5 seconds"),
    Effect.catch(() => Effect.succeed("unavailable" as const)),
  );

const CheckoutResponse = Schema.Struct({ url: Schema.NonEmptyString });
const PortalResponse = Schema.Struct({ customer_portal_url: Schema.NonEmptyString });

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

  const productId =
    plan.tier === "full"
      ? plan.interval === "annual"
        ? catalog.value.fullAnnual
        : catalog.value.fullMonthly
      : plan.interval === "annual"
        ? catalog.value.liteAnnual
        : catalog.value.liteMonthly;

  const response = yield* Effect.tryPromise({
    try: async (signal) => {
      const res = await read(new URL("/v1/checkouts/", polarBase(catalog.value)), {
        method: "POST",
        headers: {
          authorization: "Bearer " + catalog.value.token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          products: [productId],
          external_customer_id: user.id,
          customer_email: user.email,
          success_url: "https://junkyardindex.com/settings/searches?checkout=success",
        }),
        redirect: "manual",
        signal,
      });

      if (!res.ok) throw new BillingUnavailable();

      return res.json();
    },
    catch: () => new BillingUnavailable(),
  }).pipe(Effect.option);

  if (Option.isNone(response)) return null;

  const decoded = yield* Schema.decodeUnknownEffect(CheckoutResponse)(response.value).pipe(
    Effect.option,
  );

  return Option.isSome(decoded) ? decoded.value.url : null;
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
