import { Schema } from "effect";

type VerifiedDelivery = {
  readonly deliveryId: string;
  readonly digest: string;
  readonly occurredAt: string;
  readonly organizationId: string;
  readonly customerId: string;
  readonly externalId: string;
};

export type PolarEvent = VerifiedDelivery &
  (
    | { readonly type: "customer.state_changed"; readonly productIds: ReadonlyArray<string> }
    | {
        readonly type: "subscription.created";
        readonly subscriptionId: string;
        readonly checkoutId: string | null;
        readonly productId: string;
      }
  );

export class PolarConflict extends Schema.TaggedError<PolarConflict>()("PolarConflict", {
  message: Schema.String,
}) {}
