import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";

const id = Schema.NonEmptyString;
const BillingTier = Schema.Literals(["free", "lite", "full"]);
const PolarEnvironment = Schema.Literals(["sandbox", "production"]);

export const Catalog = Schema.Array(
  Schema.Struct({ productId: id, tier: Schema.Literals(["lite", "full"]) }),
);

export const SubscriptionStatus = Schema.Literals([
  "active",
  "trialing",
  "canceled",
  "past_due",
  "incomplete",
  "incomplete_expired",
  "unpaid",
]);

const Subscription = Schema.Struct({
  id,
  customerId: id,
  externalId: Schema.NullOr(id),
  productId: id,
  status: SubscriptionStatus,
  active: Schema.Boolean,
});

const Account = Schema.Struct({ externalId: id, customerId: Schema.NullOr(id), tier: BillingTier });

const Content = Schema.Struct({
  version: Schema.Literal(1),
  environment: PolarEnvironment,
  organizationId: id,
  authIdsSha256: id,
  catalog: Catalog,
  accounts: Schema.Array(Account),
  subscriptions: Schema.Array(Subscription),
  unboundCustomers: Schema.Array(Schema.Struct({ customerId: id, deletedAt: Schema.NullOr(id) })),
  outstandingCheckouts: Schema.Literal(0),
});

const Receipt = Schema.Struct({
  mode: Schema.Literals(["fenced", "observation"]),
  readStartedAt: id,
  readCompletedAt: id,
  sourceBackupSha256: Schema.NullOr(id),
  body: Content,
  sha256: id,
  receiptSha256: id,
});

export type PolarReceipt = typeof Receipt.Type;

export type PolarContent = typeof Content.Type;

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const invalid = (message: string) => new CaptureFailed({ message });
export const compareIds = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

export const grantsAccess = (status: typeof SubscriptionStatus.Type) =>
  status === "active" || status === "trialing";

export const terminal = (status: typeof SubscriptionStatus.Type) =>
  status === "canceled" || status === "incomplete_expired" || status === "unpaid";

export function sealReceipt(
  mode: PolarReceipt["mode"],
  readStartedAt: string,
  readCompletedAt: string,
  body: PolarContent,
  sourceBackupSha256: string | null,
) {
  const sha256 = digest(JSON.stringify(body));
  const envelope = { mode, readStartedAt, readCompletedAt, sourceBackupSha256, body, sha256 };

  return { ...envelope, receiptSha256: digest(JSON.stringify(envelope)) };
}

function ascending(ids: readonly string[]) {
  return ids.every((key, i) => i === 0 || compareIds(ids[i - 1] ?? "", key) < 0);
}

function iso(value: string) {
  const date = new Date(value);

  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

export const decodePolarReceipt = (text: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Receipt))(text, {
    onExcessProperty: "error",
  }).pipe(
    Effect.mapError(() => invalid("Invalid Polar reconciliation receipt format.")),
    Effect.flatMap((r) =>
      Effect.gen(function* () {
        const { body } = r;

        const calculated = sealReceipt(
          r.mode,
          r.readStartedAt,
          r.readCompletedAt,
          body,
          r.sourceBackupSha256,
        );

        if (
          r.sha256 !== calculated.sha256 ||
          r.receiptSha256 !== calculated.receiptSha256 ||
          (r.mode === "fenced"
            ? !/^[a-f0-9]{64}$/u.test(r.sourceBackupSha256 ?? "")
            : r.sourceBackupSha256 !== null) ||
          !iso(r.readStartedAt) ||
          !iso(r.readCompletedAt) ||
          r.readCompletedAt < r.readStartedAt
        )
          return yield* invalid("Polar receipt digest or observation interval differs.");
        const owners = body.accounts.map((account) => account.externalId);

        if (
          !ascending(owners) ||
          body.authIdsSha256 !== digest(JSON.stringify(owners)) ||
          !ascending(body.catalog.map((product) => product.productId)) ||
          !ascending(body.subscriptions.map((sub) => sub.id))
        )
          return yield* invalid(
            "Polar receipt contains a duplicate, missing or unordered identity.",
          );
        const lite = body.catalog.filter((p) => p.tier === "lite").length;

        if (
          lite !== 2 ||
          ![4, 5].includes(body.catalog.length) ||
          (body.environment === "production" && body.catalog.length !== 5)
        )
          return yield* invalid("The configured application catalog is incomplete.");
        const customers = new Set<string>();
        const byOwner = new Map(body.accounts.map((a) => [a.externalId, a]));
        const tiers = new Map<string, typeof BillingTier.Type>();
        const products = new Map(body.catalog.map((p) => [p.productId, p.tier]));

        for (const sub of body.subscriptions) {
          const productTier = products.get(sub.productId);

          if (!productTier || grantsAccess(sub.status) !== sub.active)
            return yield* invalid("Subscription ownership, catalog or active status differs.");

          if (sub.externalId === null) {
            if (!terminal(sub.status))
              return yield* invalid("An unbound subscription can still produce a charge.");
            customers.add(sub.customerId);
            continue;
          }

          if (byOwner.get(sub.externalId)?.customerId !== sub.customerId)
            return yield* invalid("Subscription customer differs from its auth owner.");

          if (sub.active && tiers.get(sub.externalId) !== "full")
            tiers.set(sub.externalId, productTier);
        }

        const unboundIds = body.unboundCustomers.map((c) => c.customerId);

        if (
          !ascending(unboundIds) ||
          unboundIds.length !== customers.size ||
          body.unboundCustomers.some(
            (c) => !customers.has(c.customerId) || (c.deletedAt !== null && !iso(c.deletedAt)),
          )
        )
          return yield* invalid(
            "Historical Polar customers differ from the unbound subscription records.",
          );

        for (const account of body.accounts) {
          if (
            account.tier !== (tiers.get(account.externalId) ?? "free") ||
            (account.customerId && customers.has(account.customerId))
          )
            return yield* invalid(
              "Customer state disagrees with the subscription census or an owner is duplicated.",
            );

          if (account.customerId) customers.add(account.customerId);
        }

        return r;
      }),
    ),
  );
