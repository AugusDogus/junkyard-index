import { Effect, Redacted, Schema } from "effect";
import {
  type Catalog,
  type PolarContent,
  compareIds,
  digest,
  grantsAccess,
  invalid,
  SubscriptionStatus,
  terminal,
} from "./polar-reconcile-receipt.ts";

const id = Schema.NonEmptyString;

const MissingCustomer = Schema.Struct({
  error: Schema.Literal("ResourceNotFound"),
  detail: Schema.String,
});

const Product = Schema.Struct({ id, organization_id: id });

const Subscription = Schema.Struct({
  id,
  status: SubscriptionStatus,
  product_id: id,
  customer_id: id,
  customer: Schema.Struct({
    id,
    external_id: Schema.NullOr(id),
    organization_id: id,
    deleted_at: Schema.NullOr(id),
  }),
});

const Page = Schema.Struct({
  items: Schema.Array(Subscription),
  pagination: Schema.Struct({ total_count: Schema.Natural, max_page: Schema.Natural }),
});

const Checkouts = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id })),
  pagination: Schema.Struct({ total_count: Schema.Natural, max_page: Schema.Natural }),
});

const State = Schema.Struct({
  id,
  external_id: Schema.NullOr(id),
  organization_id: id,
  active_subscriptions: Schema.Array(
    Schema.Struct({ id, product_id: id, status: Schema.Literals(["active", "trialing"]) }),
  ),
});

type Environment = PolarContent["environment"];

type CatalogItems = typeof Catalog.Type;

export type PolarTransport = (url: URL, init: RequestInit) => Promise<Response>;

export const readPolar = Effect.fnUntraced(function* (
  environment: Environment,
  catalog: CatalogItems,
  externalIds: readonly string[],
  token: Redacted.Redacted<string>,
  transport: PolarTransport = fetch,
) {
  const origin =
    environment === "production" ? "https://api.polar.sh" : "https://sandbox-api.polar.sh";

  const get = (path: string, operation: string) =>
    Effect.tryPromise({
      try: (signal) =>
        transport(new URL(path, origin), {
          method: "GET",
          redirect: "error",
          headers: { authorization: "Bearer " + Redacted.value(token) },
          signal,
        }),
      catch: () => invalid(`Polar ${operation} GET failed. Rerun the reconciliation.`),
    });

  const body = <S extends Schema.Top>(
    schema: S,
    response: Response,
    operation: string,
    expected = 200,
  ) =>
    Effect.gen(function* () {
      if (response.status !== expected)
        return yield* invalid(`Polar ${operation} returned HTTP ${response.status}.`);

      const json = yield* Effect.tryPromise({
        try: () => response.json(),
        catch: () => invalid(`Polar ${operation} response was interrupted.`),
      });

      return yield* Schema.decodeUnknownEffect(schema)(json).pipe(
        Effect.mapError(() =>
          invalid(`Polar ${operation} response differs from the reviewed schema.`),
        ),
      );
    });

  const owners = [...externalIds].sort(compareIds);
  const products = [...catalog].sort((a, b) => compareIds(a.productId, b.productId));
  const productTier = new Map(products.map((p) => [p.productId, p.tier]));
  const liteCount = products.filter((p) => p.tier === "lite").length;

  if (
    !products.every((p) => p.productId.length > 0) ||
    new Set(owners).size !== owners.length ||
    productTier.size !== products.length ||
    liteCount !== 2 ||
    ![4, 5].includes(products.length)
  )
    return yield* invalid("Auth identities or product configuration are incomplete or duplicated.");
  let organizationId = "";

  for (const p of products) {
    const record = yield* body(
      Product,
      yield* get("/v1/products/" + encodeURIComponent(p.productId), "product"),
      "product",
    );

    if (record.id !== p.productId || (organizationId && record.organization_id !== organizationId))
      return yield* invalid("Configured Polar products have inconsistent IDs or organizations.");
    organizationId = record.organization_id;
  }

  const query = new URLSearchParams({ organization_id: organizationId, limit: "100" });

  for (const p of products) query.append("product_id", p.productId);
  const pending = new URLSearchParams(query);
  pending.append("status", "open");
  pending.append("status", "confirmed");

  const open = yield* body(
    Checkouts,
    yield* get("/v1/checkouts/?" + pending, "checkout census"),
    "checkout census",
  );

  if (open.pagination.total_count || open.items.length || open.pagination.max_page > 1)
    return yield* invalid(
      `Outstanding application checkouts: ${open.pagination.total_count}. Drain open and confirmed checkouts before seeding.`,
    );
  const subscriptions: Array<PolarContent["subscriptions"][number]> = [];
  const seen = new Set<string>();
  const roster = new Set(owners);
  const unbound = new Map<string, string | null>();
  let expected = -1;

  for (let page = 1; ; page++) {
    query.set("page", String(page));

    const batch = yield* body(
      Page,
      yield* get("/v1/subscriptions/?" + query, "subscription census"),
      "subscription census",
    );

    const { total_count, max_page } = batch.pagination;

    if (
      (expected >= 0 && expected !== total_count) ||
      (max_page !== Math.ceil(total_count / 100) && !(total_count === 0 && max_page === 1)) ||
      batch.items.length !== Math.min(100, total_count - subscriptions.length)
    )
      return yield* invalid(
        "Polar subscription pagination is incomplete or changed during capture.",
      );
    expected = total_count;

    for (const s of batch.items) {
      const owner = s.customer.external_id;

      if (
        seen.has(s.id) ||
        (owner === null ? !terminal(s.status) : !roster.has(owner)) ||
        !productTier.has(s.product_id) ||
        s.customer_id !== s.customer.id ||
        s.customer.organization_id !== organizationId
      )
        return yield* invalid(
          "A scoped subscription has a duplicate ID, unknown owner, product or organization.",
        );

      if (owner === null) {
        const value = s.customer.deleted_at;

        if (
          value !== null &&
          (!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/u.test(value) ||
            !Number.isFinite(Date.parse(value)))
        )
          return yield* invalid("Polar historical customer has an invalid deletion time.");
        const deletedAt = value === null ? null : new Date(value).toISOString();

        if (unbound.has(s.customer_id) && unbound.get(s.customer_id) !== deletedAt)
          return yield* invalid(
            "Polar historical customer deletion facts changed between subscriptions.",
          );
        unbound.set(s.customer_id, deletedAt);
      }

      seen.add(s.id);
      subscriptions.push({
        id: s.id,
        customerId: s.customer_id,
        externalId: owner,
        productId: s.product_id,
        status: s.status,
        active: grantsAccess(s.status),
      });
    }

    if (page >= max_page) break;
  }

  subscriptions.sort((a, b) => compareIds(a.id, b.id));
  const accounts: Array<PolarContent["accounts"][number]> = [];

  const unboundCustomers = [...unbound]
    .sort(([left], [right]) => compareIds(left, right))
    .map(([customerId, deletedAt]) => ({ customerId, deletedAt }));

  for (const { customerId, deletedAt } of unboundCustomers) {
    const response = yield* get(
      "/v1/customers/" + encodeURIComponent(customerId) + "/state",
      "unbound history",
    );

    if (response.status === 404 && deletedAt !== null) {
      yield* body(MissingCustomer, response, "deleted historical customer", 404);
      continue;
    }

    const state = yield* body(State, response, "unbound history");

    if (
      state.id !== customerId ||
      state.organization_id !== organizationId ||
      state.external_id !== null ||
      state.active_subscriptions.length > 0 ||
      deletedAt !== null
    )
      return yield* invalid(
        "A historical Polar customer has active subscriptions, a changed owner or a different deletion state.",
      );
  }

  const customers = new Set(unbound.keys());

  for (const owner of owners) {
    const listed = subscriptions.filter((s) => s.externalId === owner);

    const response = yield* get(
      "/v1/customers/external/" + encodeURIComponent(owner) + "/state",
      "customer state",
    );

    if (response.status === 404 && !listed.length) {
      yield* body(MissingCustomer, response, "customer absence", 404);
      accounts.push({ externalId: owner, customerId: null, tier: "free" });
      continue;
    }

    const state = yield* body(State, response, "customer state");

    if (
      state.external_id !== owner ||
      state.organization_id !== organizationId ||
      customers.has(state.id) ||
      listed.some((s) => s.customerId !== state.id)
    )
      return yield* invalid(
        "Customer state ID or organization does not match its auth owner and subscriptions.",
      );
    customers.add(state.id);

    const active = new Map<string, PolarContent["subscriptions"][number]>();

    for (const sub of listed) if (sub.active) active.set(sub.id, sub);

    let tier: PolarContent["accounts"][number]["tier"] = "free";

    for (const s of state.active_subscriptions) {
      const match = active.get(s.id);
      const product = productTier.get(s.product_id);

      if (!product || !match || match.productId !== s.product_id || match.status !== s.status)
        return yield* invalid(
          "Customer active subscriptions differ from the scoped subscription census.",
        );
      active.delete(s.id);

      if (tier !== "full") tier = product;
    }

    if (active.size)
      return yield* invalid("Customer state omitted an active application subscription.");
    accounts.push({ externalId: owner, customerId: state.id, tier });
  }

  return {
    version: 1,
    environment,
    organizationId,
    authIdsSha256: digest(JSON.stringify(owners)),
    catalog: products,
    accounts,
    subscriptions,
    unboundCustomers,
    outstandingCheckouts: 0,
  } satisfies PolarContent;
});
