import type { DeliveryMethod, PayoutStatus } from "@junkyard-index/hosted-cloud-web/bounties";
import { Cause, Clock, Config, Effect, Option, Predicate, Redacted, Result, Schema } from "effect";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  STRIPE_API_BASE,
  STRIPE_API_VERSION,
  stripeGet,
  StripeGetTimeoutError,
} from "../infrastructure/stripe-get.ts";
import { emitOpsWebhook } from "../telemetry/ops-webhook.ts";

export const bountyStripeConnectKey = "JUNKYARD_BOUNTY_STRIPE_CONNECT";
export const bountyStripeConnectSecret = Config.option(Config.Redacted(bountyStripeConnectKey));
export const bountyConnectWebhookSecretKey = "JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET";

export const bountyConnectWebhookSecret = Config.option(
  Config.Redacted(bountyConnectWebhookSecretKey),
);

const ConnectSettings = Schema.Struct({
  secretKey: Schema.String.check(Schema.isPattern(/^(?:[sr]k_(?:test|live)|rkcs_test)_.+$/u)),
  webhookSecret: Schema.String.check(Schema.isPattern(/^whsec_.+$/u)),
  enabled: Schema.Boolean,
});

const ValidWebhookSecret = Schema.String.check(Schema.isPattern(/^whsec_.+$/u));

export class BountyStripeError extends Schema.TaggedError<BountyStripeError>()(
  "BountyStripeError",
  {
    operation: Schema.String,
    detail: Schema.optionalKey(Schema.String),
    type: Schema.optionalKey(Schema.String),
    code: Schema.optionalKey(Schema.String),
    status: Schema.optionalKey(Schema.Int),
    /** Stripe repeated the answer it stored for this idempotency key. */
    replayed: Schema.optionalKey(Schema.Boolean),
  },
) {
  override get message() {
    return this.detail ? `${this.operation}: ${this.detail}` : this.operation;
  }

  get httpStatus() {
    return this.status;
  }

  get idempotentReplayed() {
    return this.replayed === true;
  }
}

const PLATFORM_NOT_READY_PATTERNS = [
  /approved connect platform setup/iu,
  /signed up for connect/iu,
  /complete your platform profile/iu,
  /connect platform profile/iu,
  /cannot create connected accounts/iu,
  /must be enabled for connect/iu,
  /responsibilities of managing losses|loss liability/iu,
];

export function isConnectPlatformNotReadyError(error: BountyStripeError): boolean {
  if (error.status !== 400 && error.status !== 403) return false;
  const text = error.detail ?? "";

  return PLATFORM_NOT_READY_PATTERNS.some((pattern) => pattern.test(text));
}

// Stripe may have made the transfer. Nothing may be sent again until Stripe has been asked.
class TransferUnconfirmed extends Schema.TaggedError<TransferUnconfirmed>()("TransferUnconfirmed", {
  message: Schema.String,
}) {}

/** The payment cannot cover this payout, so nothing was sent and a person has to settle it. */
export class PayoutBlocked extends Schema.TaggedError<PayoutBlocked>()("PayoutBlocked", {
  reason: Schema.Literals(["disputed", "refunded"]),
  chargeId: Schema.String,
}) {
  override get message() {
    const cause = this.reason === "disputed" ? "is disputed" : "has less left than the payout";

    return `charge ${this.chargeId} ${cause}; settle this payout in Stripe`;
  }
}

/** Stripe does not accept payouts to the puller's account right now, so nothing was sent. */
export class PayoutAccountNotReady extends Schema.TaggedError<PayoutAccountNotReady>()(
  "PayoutAccountNotReady",
  { payoutStatus: Schema.Literals(["pending", "restricted"]) },
) {
  override get message() {
    return `the puller's Stripe account is ${this.payoutStatus}`;
  }
}

// Stripe took the refund and the bank sent it back. The money is in our Stripe balance, and Stripe says
// to pay the buyer another way, so nothing may send the refund again by itself.
class RefundReturned extends Schema.TaggedError<RefundReturned>()("RefundReturned", {
  message: Schema.String,
}) {}

export interface BountyStripeConnect {
  readonly token: Redacted.Redacted<string>;
  readonly webhookSecret: Redacted.Redacted<string>;
  readonly connectWebhookSecret?: Redacted.Redacted<string>;
  readonly live: boolean;
  readonly enabled: boolean;
  readonly transport: (url: URL, init: RequestInit) => Promise<Response>;
}

export const bountyStripeConnectSettings = Effect.gen(function* () {
  const secret = yield* bountyStripeConnectSecret;

  if (Option.isNone(secret)) return null;

  const settings = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ConnectSettings))(
    Redacted.value(secret.value),
  ).pipe(Effect.mapError(() => new BountyStripeError({ operation: "decode configuration" })));

  if (!settings.enabled) return null;

  const live = /^[sr]k_live_/u.test(settings.secretKey);

  const production = yield* Config.Boolean("JUNKYARD_PRODUCTION_WRITES").pipe(
    Config.withDefault(false),
  );

  // Never allow live Stripe keys outside production writes.
  if (live && !production)
    return yield* new BountyStripeError({
      operation: "match Stripe Connect key mode with Worker environment",
    });

  const rawConnectWebhook = yield* bountyConnectWebhookSecret;

  const connectWebhookSecret = Option.flatMap(rawConnectWebhook, (value) =>
    Schema.decodeUnknownOption(ValidWebhookSecret)(Redacted.value(value).trim()),
  );

  const config: BountyStripeConnect = {
    token: Redacted.make(settings.secretKey),
    webhookSecret: Redacted.make(settings.webhookSecret),
    ...(Option.isSome(connectWebhookSecret)
      ? { connectWebhookSecret: Redacted.make(connectWebhookSecret.value) }
      : undefined),
    live,
    enabled: settings.enabled,
    transport: (url: URL, init: RequestInit) => fetch(url, init),
  };

  return config;
});

const StripeErrorBody = Schema.Struct({
  error: Schema.Struct({
    type: Schema.optionalKey(Schema.NullOr(Schema.String)),
    code: Schema.optionalKey(Schema.NullOr(Schema.String)),
    message: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
});

const connectStripeRequest = (
  connect: BountyStripeConnect,
  path: string,
  fields?: URLSearchParams,
  idempotencyKey?: string,
) => {
  const operation = path.split("?")[0] ?? "request";

  const parseConnectResponse = (ok: boolean, status: number, headers: Headers, text: string) => {
    if (!ok) {
      const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(StripeErrorBody))(text);
      const error = Option.isSome(parsed) ? parsed.value.error : undefined;
      const stripeType = error?.type ?? undefined;
      const stripeCode = error?.code ?? undefined;
      const stripeMessage = error?.message ?? undefined;

      throw new BountyStripeError({
        operation,
        status,
        detail: stripeMessage ? `HTTP ${status}: ${stripeMessage}` : `HTTP ${status}`,
        ...(stripeType ? { type: stripeType } : undefined),
        ...(stripeCode ? { code: stripeCode } : undefined),
        replayed: headers.get("idempotent-replayed") === "true",
      });
    }

    return JSON.parse(text);
  };

  if (fields === undefined) {
    return Effect.tryPromise({
      try: async (signal) => {
        const result = await stripeGet({
          transport: connect.transport,
          token: connect.token,
          path,
          signal,
          attemptTimeoutMs: 5_000,
          maxTimeoutAttempts: 2,
        });

        return parseConnectResponse(result.ok, result.status, result.headers, result.text);
      },
      catch: (cause) =>
        cause instanceof BountyStripeError
          ? cause
          : cause instanceof StripeGetTimeoutError
            ? new Cause.TimeoutError(cause.message)
            : new BountyStripeError({
                operation,
                ...(cause instanceof Error ? { detail: cause.message } : undefined),
              }),
    }).pipe(Effect.timeout("11 seconds"));
  }

  return Effect.tryPromise({
    try: async (signal) => {
      const response = await connect.transport(new URL(STRIPE_API_BASE + path), {
        method: "POST",
        headers: {
          authorization: "Bearer " + Redacted.value(connect.token),
          "stripe-version": STRIPE_API_VERSION,
          ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : undefined),
        },
        body: fields,
        redirect: "manual",
        signal,
      });

      const text = await response.text();

      return parseConnectResponse(response.ok, response.status, response.headers, text);
    },
    catch: (cause) =>
      cause instanceof BountyStripeError
        ? cause
        : new BountyStripeError({
            operation,
            ...(cause instanceof Error ? { detail: cause.message } : undefined),
          }),
  }).pipe(Effect.timeout("8 seconds"));
};

const ExpressAccountResponse = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^acct_[a-zA-Z0-9]+$/u)),
  details_submitted: Schema.optionalKey(Schema.Boolean),
  payouts_enabled: Schema.optionalKey(Schema.Boolean),
  capabilities: Schema.optionalKey(
    Schema.Struct({
      transfers: Schema.optionalKey(Schema.String),
    }),
  ),
  requirements: Schema.optionalKey(
    Schema.Struct({
      disabled_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});

export function derivePayoutStatus(account: typeof ExpressAccountResponse.Type): PayoutStatus {
  // Stripe gives a reason from the start, so before the form is finished it only means "not done yet".
  if (account.requirements?.disabled_reason)
    return account.details_submitted ? "restricted" : "pending";

  if (
    account.details_submitted === true &&
    account.payouts_enabled === true &&
    account.capabilities?.transfers === "active"
  )
    return "enabled";

  return "pending";
}

const ExpressAccountWithMetadata = Schema.Struct({
  ...ExpressAccountResponse.fields,
  metadata: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        jyi_user_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const AccountListPage = Schema.Struct({
  data: Schema.Array(ExpressAccountWithMetadata),
  has_more: Schema.Boolean,
});

const MAX_ACCOUNT_PAGES = 50;

/**
 * Searches Stripe for an existing Express account tagged with `metadata.jyi_user_id === userId`.
 * Fails closed if the list exceeds `MAX_ACCOUNT_PAGES` so a truncated scan cannot trigger a duplicate create.
 */
export const findExpressAccountByUserId = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  userId: string,
) {
  let after: string | undefined;

  for (let page = 0; page < MAX_ACCOUNT_PAGES; page += 1) {
    const query = new URLSearchParams({
      limit: "100",
      ...(after === undefined ? undefined : { starting_after: after }),
    });

    const wire = yield* connectStripeRequest(connect, `accounts?${query}`);

    const { data, has_more } = yield* Schema.decodeUnknownEffect(AccountListPage)(wire).pipe(
      Effect.mapError(() => new BountyStripeError({ operation: "decode express account list" })),
    );

    const matched = data.find((account) => account.metadata?.jyi_user_id === userId);

    if (matched) {
      return {
        accountId: matched.id,
        payoutStatus: derivePayoutStatus(matched),
      };
    }

    after = data.at(-1)?.id;

    if (!has_more || after === undefined) return null;
  }

  return yield* new BountyStripeError({
    operation: "list express accounts",
    detail: `more than ${MAX_ACCOUNT_PAGES} pages while looking up existing connected account`,
  });
});

export const createExpressAccount = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  input: {
    readonly userId: string;
    readonly email: string;
    readonly idempotencyKey?: string;
  },
) {
  const fields = new URLSearchParams({
    type: "express",
    country: "US",
    email: input.email,
    business_type: "individual",
    "capabilities[transfers][requested]": "true",
    "business_profile[product_description]": "Salvage yard automotive parts pulling services",
    "metadata[jyi_user_id]": input.userId,
  });

  const wire = yield* connectStripeRequest(
    connect,
    "accounts",
    fields,
    input.idempotencyKey ?? `jyi-bounty-acct:${input.userId}`,
  );

  const account = yield* Schema.decodeUnknownEffect(ExpressAccountResponse)(wire).pipe(
    Effect.mapError(() => new BountyStripeError({ operation: "decode express account" })),
  );

  return {
    accountId: account.id,
    payoutStatus: derivePayoutStatus(account),
  };
});

const AccountLinkResponse = Schema.Struct({
  url: Schema.String.check(Schema.isPattern(/^https:\/\/connect\.stripe\.com\//u)),
});

export const createOnboardingLink = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  input: {
    readonly accountId: string;
    readonly origin: string;
  },
) {
  const fields = new URLSearchParams({
    account: input.accountId,
    type: "account_onboarding",
    return_url: `${input.origin}/bounties?connect=return`,
    refresh_url: `${input.origin}/bounties?connect=refresh`,
  });

  const wire = yield* connectStripeRequest(connect, "account_links", fields);

  const link = yield* Schema.decodeUnknownEffect(AccountLinkResponse)(wire).pipe(
    Effect.mapError(() => new BountyStripeError({ operation: "decode onboarding link" })),
  );

  return link.url;
});

export const fetchExpressAccountStatus = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  accountId: string,
) {
  const wire = yield* connectStripeRequest(connect, `accounts/${encodeURIComponent(accountId)}`);

  const account = yield* Schema.decodeUnknownEffect(ExpressAccountResponse)(wire).pipe(
    Effect.mapError(() => new BountyStripeError({ operation: "decode express account status" })),
  );

  return derivePayoutStatus(account);
});

const CheckoutSessionResponse = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^cs_[a-zA-Z0-9_]+$/u)),
  url: Schema.String.check(Schema.isPattern(/^https:\/\/checkout\.stripe\.com\//u)),
});

export const createEscrowCheckoutSession = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  input: {
    readonly bountyId: string;
    readonly attempt: string;
    readonly partName: string;
    readonly vehicleLabel: string;
    readonly buyerEmail: string;
    readonly bountyCents: number;
    readonly shippingCents: number;
    readonly platformFeeCents: number;
    readonly pullerPayoutCents: number;
    readonly deliveryMethod: DeliveryMethod;
    readonly origin: string;
  },
) {
  const transferGroup = `bounty_${input.bountyId}`;

  const fields = new URLSearchParams({
    mode: "payment",
    // The bounty flow records only payments that complete at checkout.
    "allowed_payment_method_types[0]": "card",
    // Link would add bank and pay-later payments to a card-only page.
    "wallet_options[link][display]": "never",
    customer_email: input.buyerEmail,
    success_url: `${input.origin}/bounties?escrow=funded&bounty=${encodeURIComponent(input.bountyId)}`,
    cancel_url: `${input.origin}/bounties?escrow=cancelled&bounty=${encodeURIComponent(input.bountyId)}`,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(input.bountyCents),
    "line_items[0][price_data][product_data][name]": `Parts-Puller Bounty: ${input.partName.slice(0, 120)}`,
    "line_items[0][price_data][product_data][description]": `${input.vehicleLabel} (we hold the payment until you confirm you have the part; includes 15% middleman fee)`,
    "payment_intent_data[transfer_group]": transferGroup,
    "payment_intent_data[metadata][jyi_bounty_id]": input.bountyId,
    "payment_intent_data[metadata][jyi_platform_fee_cents]": String(input.platformFeeCents),
    "payment_intent_data[metadata][jyi_puller_payout_cents]": String(input.pullerPayoutCents),
    "metadata[jyi_bounty_id]": input.bountyId,
    "metadata[jyi_flow]": "bounty_escrow",
    // Stripe keeps the phone number and address. `readCheckoutContact` reads them when they are needed.
    "phone_number_collection[enabled]": "true",
  });

  if (input.deliveryMethod === "ship") {
    fields.set("shipping_address_collection[allowed_countries][0]", "US");
    fields.set(
      "custom_text[shipping_address][message]",
      "Your puller sends the part here. We show your address and phone number only to them, while we hold your payment. We close them 30 days after they ship it, or later if we are settling a problem.",
    );
  } else {
    fields.set(
      "custom_text[submit][message]",
      "Your puller uses your phone number to set up the pickup. We show it only to them, while we hold your payment. We close it 30 days after they pull the part, or later if we are settling a problem.",
    );
  }

  if (input.shippingCents > 0) {
    fields.set("line_items[1][quantity]", "1");
    fields.set("line_items[1][price_data][currency]", "usd");
    fields.set("line_items[1][price_data][unit_amount]", String(input.shippingCents));
    fields.set("line_items[1][price_data][product_data][name]", "Part Packing & Shipping Budget");
    fields.set(
      "line_items[1][price_data][product_data][description]",
      "100% passed through to puller upon delivery",
    );
  }

  const key = `jyi-bounty-checkout:${input.bountyId}:${input.attempt}`;
  const wire = yield* connectStripeRequest(connect, "checkout/sessions", fields, key);

  const session = yield* Schema.decodeUnknownEffect(CheckoutSessionResponse)(wire).pipe(
    Effect.mapError(() => new BountyStripeError({ operation: "decode checkout session" })),
  );

  return {
    sessionId: session.id,
    url: session.url,
  };
});

const CheckoutSessionPage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String.check(Schema.isPattern(/^cs_[a-zA-Z0-9_]+$/u)),
      created: Schema.Int,
      status: Schema.NullOr(Schema.String),
      payment_status: Schema.String,
      payment_intent: Schema.NullOr(Schema.String),
      url: Schema.NullOr(Schema.String),
      metadata: Schema.NullOr(
        Schema.Struct({ jyi_bounty_id: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
      ),
    }),
  ),
  has_more: Schema.Boolean,
});

const CheckoutContactPage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      customer_details: Schema.optionalKey(
        Schema.NullOr(Schema.Struct({ phone: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
      ),
      collected_information: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            shipping_details: Schema.optionalKey(
              Schema.NullOr(
                Schema.Struct({
                  name: Schema.NullOr(Schema.String),
                  address: Schema.Struct({
                    line1: Schema.NullOr(Schema.String),
                    line2: Schema.NullOr(Schema.String),
                    city: Schema.NullOr(Schema.String),
                    state: Schema.NullOr(Schema.String),
                    postal_code: Schema.NullOr(Schema.String),
                  }),
                }),
              ),
            ),
          }),
        ),
      ),
    }),
  ),
});

/**
 * What the buyer typed on the payment page. It is private: it goes to the caller only, and never into an
 * error, because decoding errors quote what they could not read.
 */
export const readCheckoutContact = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  paymentIntentId: string,
) {
  const query = new URLSearchParams({ payment_intent: paymentIntentId, limit: "1" });

  const wire = yield* connectStripeRequest(connect, `checkout/sessions?${query}`).pipe(
    Effect.catchTag("BountyStripeError", ({ detail: _quoted, ...error }) =>
      Effect.fail(
        new BountyStripeError({
          operation: "read checkout contact",
          ...(error.status === undefined ? undefined : { status: error.status }),
          ...(error.type === undefined ? undefined : { type: error.type }),
          ...(error.code === undefined ? undefined : { code: error.code }),
        }),
      ),
    ),
  );

  const { data } = yield* Schema.decodeUnknownEffect(CheckoutContactPage)(wire).pipe(
    Effect.mapError(() => new BountyStripeError({ operation: "decode checkout contact" })),
  );

  const session = data[0];
  const shipping = session?.collected_information?.shipping_details;
  const address = shipping?.address;

  return {
    phone: session?.customer_details?.phone || null,
    shipTo:
      shipping?.name && address?.line1 && address.city && address.state && address.postal_code
        ? {
            name: shipping.name,
            line1: address.line1,
            line2: address.line2 || null,
            city: address.city,
            state: address.state,
            postalCode: address.postal_code,
          }
        : null,
  };
});

const MAX_SESSION_PAGES = 20;

// Stripe cannot filter sessions by metadata, so this reads every session made since the bounty was
// claimed. A list that is cut short fails, because a missed session could be a paid one.
const listEscrowSessions = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  input: { readonly bountyId: string; readonly since: number },
) {
  const sessions: (typeof CheckoutSessionPage.Type)["data"][number][] = [];
  let after: string | undefined;

  for (let page = 0; page < MAX_SESSION_PAGES; page += 1) {
    const query = new URLSearchParams({
      "created[gte]": String(input.since),
      limit: "100",
      ...(after === undefined ? undefined : { starting_after: after }),
    });

    const wire = yield* connectStripeRequest(connect, `checkout/sessions?${query}`);

    const { data, has_more } = yield* Schema.decodeUnknownEffect(CheckoutSessionPage)(wire).pipe(
      Effect.mapError(() => new BountyStripeError({ operation: "decode checkout session list" })),
    );

    sessions.push(...data.filter((session) => session.metadata?.jyi_bounty_id === input.bountyId));
    after = data.at(-1)?.id;

    if (!has_more || after === undefined) return sessions;
  }

  return yield* new BountyStripeError({
    operation: "list checkout sessions",
    detail: `more than ${MAX_SESSION_PAGES} pages since bounty ${input.bountyId} was claimed`,
  });
});

export const expireCheckoutSession = (connect: BountyStripeConnect, sessionId: string) =>
  connectStripeRequest(
    connect,
    `checkout/sessions/${encodeURIComponent(sessionId)}/expire`,
    new URLSearchParams(),
  );

type EscrowCheckout =
  | { readonly kind: "none" }
  | { readonly kind: "open"; readonly sessionId: string; readonly url: string }
  | { readonly kind: "processing" }
  | { readonly kind: "paid"; readonly paymentIntentId: string };

/**
 * Asks Stripe what became of a bounty's checkout. Afterwards at most one session can still be paid: the
 * oldest open one, or none once the buyer has paid. Every caller keeps the same one, so a URL from here
 * is the only one that works. `none` means no session was ever paid or still can be.
 */
export const findEscrowCheckout = Effect.fnUntraced(
  function* (
    connect: BountyStripeConnect,
    input: { readonly bountyId: string; readonly since: number },
  ) {
    const sessions = yield* listEscrowSessions(connect, input);

    const open = sessions
      .filter((session) => session.status === "open")
      .toSorted((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));

    const finished = sessions.filter(
      (session) => session.status !== "open" && session.status !== "expired",
    );

    const [kept, ...extra] = open;

    yield* Effect.forEach(finished.length > 0 ? open : extra, ({ id }) =>
      expireCheckoutSession(connect, id),
    );

    const paid = finished.find((session) => session.payment_status === "paid");

    if (paid?.payment_intent)
      return {
        kind: "paid",
        paymentIntentId: paid.payment_intent,
      } satisfies EscrowCheckout;

    if (finished.length > 0) return { kind: "processing" } satisfies EscrowCheckout;

    if (!kept) return { kind: "none" } satisfies EscrowCheckout;

    if (!kept.url)
      return yield* new BountyStripeError({
        operation: "find checkout session",
        detail: `open session ${kept.id} has no URL`,
      });

    return {
      kind: "open",
      sessionId: kept.id,
      url: kept.url,
    } satisfies EscrowCheckout;
  },
  // Stripe refuses to expire a session that was just paid or expired, so look at them again.
  Effect.retry({
    times: 2,
    while: (error) => Predicate.isTagged(error, "BountyStripeError") && error.status === 400,
  }),
);

const PaymentIntentCharge = Schema.Struct({
  latest_charge: Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^(?:ch|py)_[a-zA-Z0-9_]+$/u)),
    amount: Schema.Int,
    amount_refunded: Schema.Int,
    disputed: Schema.Boolean,
  }),
});

const DisputeList = Schema.Struct({ data: Schema.Array(Schema.Struct({ status: Schema.String })) });

/**
 * Whether every dispute about a payment ended in our favour. Stripe keeps `disputed` true on the charge
 * after we win, and after a bank's question closes. An answer we cannot read fails, so nothing is paid.
 */
const wonEveryDispute = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  paymentIntentId: string,
) {
  const wire = yield* connectStripeRequest(
    connect,
    `disputes?payment_intent=${encodeURIComponent(paymentIntentId)}&limit=100`,
  );

  const { data } = yield* Schema.decodeUnknownEffect(DisputeList)(wire).pipe(
    Effect.mapError(() => new BountyStripeError({ operation: "decode dispute list" })),
  );

  return (
    data.length > 0 && data.every(({ status }) => status === "won" || status === "warning_closed")
  );
});

// 409 means another request with the same key is still running, so what it asks for may yet be made.
export const refusedOutright = (status: number | undefined) =>
  status !== undefined && status >= 400 && status < 500 && status !== 409;

const TransferResponse = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^tr_[a-zA-Z0-9_]+$/u)),
});

const TransferList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      ...TransferResponse.fields,
      amount: Schema.Int,
      destination: Schema.NullOr(Schema.String),
      reversed: Schema.Boolean,
    }),
  ),
});

interface PullerTransfer {
  readonly bountyId: string;
  readonly destinationAccountId: string;
  readonly amountCents: number;
}

/**
 * Finds the transfer an earlier release already made. A transfer in the bounty's group that is not
 * this payout, or was reversed, fails instead of letting a second one go out.
 */
export const findPullerTransfer = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  input: PullerTransfer,
) {
  const wire = yield* connectStripeRequest(
    connect,
    `transfers?transfer_group=${encodeURIComponent(`bounty_${input.bountyId}`)}&limit=100`,
  );

  const { data } = yield* Schema.decodeUnknownEffect(TransferList)(wire).pipe(
    Effect.mapError(() => new BountyStripeError({ operation: "decode transfer list" })),
  );

  if (data.length === 0) return null;

  const paid = data.find(
    (transfer) =>
      !transfer.reversed &&
      transfer.amount === input.amountCents &&
      transfer.destination === input.destinationAccountId,
  );

  if (!paid)
    return yield* new BountyStripeError({
      operation: "find transfer",
      detail: `bounty ${input.bountyId} already has a transfer that is not this payout; check it in Stripe`,
    });

  return paid.id;
});

const MAX_TRANSFER_KEYS = 10;

/**
 * Sends the payout, always with the same body, so repeating it while Stripe keeps the key cannot pay
 * twice. After that, `findPullerTransfer` is what prevents it: call it first. `TransferUnconfirmed`
 * means the transfer may exist; any other failure means it was not made.
 *
 * Stripe repeats a stored refusal even after its cause is fixed. Only such a repeated outright refusal,
 * which proves its key made no transfer, moves on to the next key. Every release walks the same keys in
 * the same order, so two at once, or one after an unclear answer, reach the same key.
 */
export const releasePullerTransfer = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  input: PullerTransfer & { readonly paymentIntentId: string },
) {
  const payment = yield* connectStripeRequest(
    connect,
    `payment_intents/${encodeURIComponent(input.paymentIntentId)}?expand[]=latest_charge`,
  );

  const { latest_charge: charge } = yield* Schema.decodeUnknownEffect(PaymentIntentCharge)(
    payment,
  ).pipe(Effect.mapError(() => new BountyStripeError({ operation: "decode payment charge" })));

  // Stripe does not promise to refuse a transfer larger than what refunds left of the charge.
  if (charge.amount - charge.amount_refunded < input.amountCents)
    return yield* new PayoutBlocked({ reason: "refunded", chargeId: charge.id });

  // Stripe takes a disputed payment back from the platform, so the payout would come out of its own money.
  if (charge.disputed && !(yield* wonEveryDispute(connect, input.paymentIntentId)))
    return yield* new PayoutBlocked({ reason: "disputed", chargeId: charge.id });

  const fields = new URLSearchParams({
    amount: String(input.amountCents),
    currency: "usd",
    destination: input.destinationAccountId,
    transfer_group: `bounty_${input.bountyId}`,
    description: `Junkyard Index bounty payout (${input.bountyId})`,
    "metadata[jyi_bounty_id]": input.bountyId,
    source_transaction: charge.id,
  });

  const send = (attempt: number): ReturnType<typeof connectStripeRequest> =>
    connectStripeRequest(
      connect,
      "transfers",
      fields,
      `jyi-bounty-transfer:${input.bountyId}${attempt === 1 ? "" : `:${attempt}`}`,
    ).pipe(
      Effect.catchIf(
        (error) =>
          Predicate.isTagged(error, "BountyStripeError") &&
          error.replayed === true &&
          refusedOutright(error.status) &&
          attempt < MAX_TRANSFER_KEYS,
        () => send(attempt + 1),
      ),
    );

  const wire = yield* send(1).pipe(
    Effect.catchTags({
      BountyStripeError: (error) =>
        Effect.fail(
          refusedOutright(error.status)
            ? error
            : new TransferUnconfirmed({ message: error.message }),
        ),
      TimeoutError: (error) => Effect.fail(new TransferUnconfirmed({ message: error.message })),
    }),
  );

  const transfer = yield* Schema.decodeUnknownEffect(TransferResponse)(wire).pipe(
    Effect.mapError(() => new TransferUnconfirmed({ message: "decode transfer" })),
  );

  return transfer.id;
});

const Refund = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z]+_[a-zA-Z0-9_]+$/u)),
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  failure_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const refundFailed = ({ status }: typeof Refund.Type) =>
  status === "failed" || status === "canceled";

const PaymentRefunds = Schema.Struct({
  latest_charge: Schema.Struct({
    amount: Schema.Int,
    amount_refunded: Schema.Int,
    refunds: Schema.Struct({
      data: Schema.Array(
        Schema.Struct({
          ...Refund.fields,
          amount: Schema.Int,
          metadata: Schema.optionalKey(
            Schema.NullOr(Schema.Struct({ jyi_bounty_id: Schema.optionalKey(Schema.String) })),
          ),
        }),
      ),
    }),
  }),
});

/**
 * Asks Stripe whether the buyer has the whole payment back. `returned` means a refund failed and nothing
 * has replaced it, and `ours` that it was the refund this app sent. The charge's own total is not enough:
 * Stripe does not say it goes down when a refund fails.
 */
export const readPaymentRefund = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  paymentIntentId: string,
) {
  const wire = yield* connectStripeRequest(
    connect,
    `payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge.refunds`,
  );

  const { latest_charge: charge } = yield* Schema.decodeUnknownEffect(PaymentRefunds)(wire).pipe(
    Effect.mapError(() => new BountyStripeError({ operation: "decode payment refunds" })),
  );

  const failed = charge.refunds.data.filter(refundFailed);
  const ourFailed = failed.find((refund) => refund.metadata?.jyi_bounty_id !== undefined);
  const returned = ourFailed ?? failed[0];

  const sent = charge.refunds.data
    .filter((refund) => !refundFailed(refund))
    .reduce((total, refund) => total + refund.amount, 0);

  if (sent >= charge.amount || (charge.amount_refunded >= charge.amount && !returned))
    return { kind: "refunded" as const };

  if (returned)
    return {
      kind: "returned" as const,
      refundId: returned.id,
      reason: returned.failure_reason ?? "unknown",
      ours: returned === ourFailed,
      owedCents: charge.amount - sent,
    };

  return { kind: "owed" as const };
});

const HOUR_MS = 3_600_000;

/**
 * Refunds the whole payment and succeeds only when Stripe took the refund, or with null when the buyer
 * already has it. Stripe replays a stored failure for as long as it keeps a key, so the key changes each
 * hour to let a later retry really run. That cannot refund twice: with no amount, Stripe refunds what is
 * left of the charge and refuses once nothing is. After its own refund came back it fails with
 * `RefundReturned` and sends nothing, until Stripe shows a refund that replaced it. A refund a person made
 * says nothing about whether this one works.
 */
export const refundEscrowPayment = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  input: {
    readonly bountyId: string;
    readonly paymentIntentId: string;
  },
) {
  const fields = new URLSearchParams({
    payment_intent: input.paymentIntentId,
    reason: "requested_by_customer",
    "metadata[jyi_bounty_id]": input.bountyId,
  });

  const before = yield* readPaymentRefund(connect, input.paymentIntentId);

  if (before.kind === "refunded") return null;

  if (before.kind === "returned" && before.ours)
    return yield* new RefundReturned({
      message: `refund ${before.refundId} came back (${before.reason}); ${before.owedCents} cents still owed`,
    });

  const hour = Math.floor((yield* Clock.currentTimeMillis) / HOUR_MS);

  const refundId = yield* connectStripeRequest(
    connect,
    "refunds",
    fields,
    `jyi-bounty-refund:${input.bountyId}:${input.paymentIntentId}:${hour}`,
  ).pipe(
    Effect.flatMap((wire) =>
      Schema.decodeUnknownEffect(Refund)(wire).pipe(
        Effect.mapError(() => new BountyStripeError({ operation: "decode refund" })),
      ),
    ),
    Effect.filterOrFail(
      (refund) => !refundFailed(refund),
      (refund) => new BountyStripeError({ operation: "refunds", detail: `${refund.id} failed` }),
    ),
    Effect.map((refund) => refund.id),
    Effect.catchTag("BountyStripeError", (error) =>
      error.code === "charge_already_refunded" ? Effect.succeed(null) : Effect.fail(error),
    ),
  );

  if (refundId !== null && before.kind === "owed") return refundId;

  // Stripe may still count a refund that failed, so "already refunded", or a refund of what it says is
  // left, does not prove that the buyer has the whole payment.
  const after = yield* readPaymentRefund(connect, input.paymentIntentId);

  if (after.kind === "refunded") return refundId;

  return yield* new RefundReturned({
    message:
      after.kind === "returned"
        ? `refund ${after.refundId} came back (${after.reason}); ${after.owedCents} cents still owed`
        : `Stripe refunded nothing more for ${input.paymentIntentId}, but the buyer is still owed money`,
  });
});

const WebhookEnvelope = Schema.Struct({
  type: Schema.NonEmptyString,
  livemode: Schema.Boolean,
  account: Schema.optionalKey(Schema.NullOr(Schema.String)),
  data: Schema.Struct({ object: Schema.Unknown }),
});

const CheckoutCompletedObject = Schema.Struct({
  payment_status: Schema.optionalKey(Schema.String),
  payment_intent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  metadata: Schema.optionalKey(
    Schema.Struct({
      jyi_bounty_id: Schema.optionalKey(Schema.String),
      jyi_flow: Schema.optionalKey(Schema.String),
    }),
  ),
});

// Stripe sends charge.refunded for every refund and sets refunded only once the whole charge is back.
const ChargeRefundedObject = Schema.Struct({
  payment_intent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  refunded: Schema.Boolean,
});

const RefundUpdatedObject = Schema.Struct({
  ...Refund.fields,
  payment_intent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  metadata: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ jyi_bounty_id: Schema.optionalKey(Schema.String) })),
  ),
});

const DisputeObject = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^(?:dp|du)_[a-zA-Z0-9_]+$/u)),
  payment_intent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.optionalKey(Schema.String),
  evidence_details: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ due_by: Schema.optionalKey(Schema.NullOr(Schema.Int)) })),
  ),
});

type BountyStripeWebhookEvent =
  | {
      readonly kind: "checkout_funded";
      readonly bountyId: string;
      readonly paymentIntentId: string;
    }
  | {
      readonly kind: "checkout_expired";
      readonly bountyId: string;
    }
  | {
      readonly kind: "account_updated";
      readonly accountId: string;
      readonly payoutStatus: PayoutStatus;
    }
  | {
      readonly kind: "charge_refunded" | "charge_partly_refunded";
      readonly paymentIntentId: string;
    }
  | {
      readonly kind: "dispute";
      readonly disputeId: string;
      readonly paymentIntentId: string;
      /** The bank only asks. No money has been taken. */
      readonly inquiry: boolean;
      /** When Stripe stops taking our answer, in Unix seconds. */
      readonly answerBy: number | null;
    }
  | {
      readonly kind: "refund_failed";
      readonly bountyId: string | null;
      readonly paymentIntentId: string;
    }
  | { readonly kind: "ignored" };

const Uuid = Schema.String.check(Schema.isUUID(4));

export const verifyBountyConnectWebhook = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  body: Uint8Array,
  signature: string,
) {
  const fields = signature.split(",").map((field) => field.trim());
  const timestamp = fields.find((field) => /^t=\d+$/u.test(field))?.slice(2);
  const now = yield* Clock.currentTimeMillis;

  if (!timestamp || Math.abs(now / 1000 - Number(timestamp)) > 300)
    return yield* new BountyStripeError({ operation: "verify webhook timestamp" });

  const webhookSecrets = [
    connect.webhookSecret,
    ...(connect.connectWebhookSecret ? [connect.connectWebhookSecret] : []),
  ];

  const expectedDigests = webhookSecrets.map((secret) =>
    createHmac("sha256", Redacted.value(secret))
      .update(timestamp + ".")
      .update(body)
      .digest(),
  );

  if (
    !fields.some((field) => {
      if (!/^v1=[a-f0-9]{64}$/u.test(field)) return false;
      const provided = Buffer.from(field.slice(3), "hex");

      return expectedDigests.some((expected) => timingSafeEqual(expected, provided));
    })
  )
    return yield* new BountyStripeError({ operation: "verify webhook signature" });

  const envelope = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(WebhookEnvelope))(
    new TextDecoder().decode(body),
  ).pipe(Effect.mapError(() => new BountyStripeError({ operation: "decode webhook envelope" })));

  if (envelope.livemode !== connect.live)
    return yield* new BountyStripeError({ operation: "verify webhook livemode" });

  const eventAccount = envelope.account ?? undefined;

  if (envelope.type === "account.updated") {
    const parsed = Schema.decodeUnknownOption(ExpressAccountResponse)(envelope.data.object);

    if (Option.isSome(parsed) && (eventAccount === undefined || eventAccount === parsed.value.id)) {
      return {
        kind: "account_updated",
        accountId: parsed.value.id,
        payoutStatus: derivePayoutStatus(parsed.value),
      } satisfies BountyStripeWebhookEvent;
    }

    return { kind: "ignored" } satisfies BountyStripeWebhookEvent;
  }

  // Platform escrow events must never originate from a connected account.
  if (eventAccount !== undefined) return { kind: "ignored" } satisfies BountyStripeWebhookEvent;

  if (envelope.type === "checkout.session.completed") {
    const parsed = Schema.decodeUnknownOption(CheckoutCompletedObject)(envelope.data.object);

    if (
      Option.isSome(parsed) &&
      parsed.value.metadata?.jyi_flow === "bounty_escrow" &&
      parsed.value.payment_status === "paid" &&
      parsed.value.metadata.jyi_bounty_id &&
      Schema.is(Uuid)(parsed.value.metadata.jyi_bounty_id) &&
      parsed.value.payment_intent &&
      /^pi_[a-zA-Z0-9_]+$/u.test(parsed.value.payment_intent)
    ) {
      return {
        kind: "checkout_funded",
        bountyId: parsed.value.metadata.jyi_bounty_id,
        paymentIntentId: parsed.value.payment_intent,
      } satisfies BountyStripeWebhookEvent;
    }

    return { kind: "ignored" } satisfies BountyStripeWebhookEvent;
  }

  if (envelope.type === "checkout.session.expired") {
    const parsed = Schema.decodeUnknownOption(CheckoutCompletedObject)(envelope.data.object);

    if (
      Option.isSome(parsed) &&
      parsed.value.metadata?.jyi_flow === "bounty_escrow" &&
      parsed.value.metadata.jyi_bounty_id &&
      Schema.is(Uuid)(parsed.value.metadata.jyi_bounty_id)
    ) {
      return {
        kind: "checkout_expired",
        bountyId: parsed.value.metadata.jyi_bounty_id,
      } satisfies BountyStripeWebhookEvent;
    }

    return { kind: "ignored" } satisfies BountyStripeWebhookEvent;
  }

  if (envelope.type === "charge.refunded") {
    const parsed = Schema.decodeUnknownOption(ChargeRefundedObject)(envelope.data.object);

    if (
      Option.isSome(parsed) &&
      parsed.value.payment_intent &&
      /^pi_[a-zA-Z0-9_]+$/u.test(parsed.value.payment_intent)
    ) {
      return {
        kind: parsed.value.refunded ? "charge_refunded" : "charge_partly_refunded",
        paymentIntentId: parsed.value.payment_intent,
      } satisfies BountyStripeWebhookEvent;
    }

    return { kind: "ignored" } satisfies BountyStripeWebhookEvent;
  }

  // A question from the bank that turns into a dispute sends no second "created".
  if (
    envelope.type === "charge.dispute.created" ||
    envelope.type === "charge.dispute.funds_withdrawn"
  ) {
    const parsed = Schema.decodeUnknownOption(DisputeObject)(envelope.data.object);

    if (
      Option.isSome(parsed) &&
      parsed.value.payment_intent &&
      /^pi_[a-zA-Z0-9_]+$/u.test(parsed.value.payment_intent)
    )
      return {
        kind: "dispute",
        disputeId: parsed.value.id,
        paymentIntentId: parsed.value.payment_intent,
        inquiry:
          envelope.type === "charge.dispute.created" &&
          (parsed.value.status?.startsWith("warning_") ?? false),
        // Stripe sends 0 when the bank takes no answer.
        answerBy: parsed.value.evidence_details?.due_by || null,
      } satisfies BountyStripeWebhookEvent;

    return { kind: "ignored" } satisfies BountyStripeWebhookEvent;
  }

  if (envelope.type === "refund.failed" || envelope.type === "refund.updated") {
    const parsed = Schema.decodeUnknownOption(RefundUpdatedObject)(envelope.data.object);

    if (
      Option.isSome(parsed) &&
      refundFailed(parsed.value) &&
      parsed.value.payment_intent &&
      /^pi_[a-zA-Z0-9_]+$/u.test(parsed.value.payment_intent)
    ) {
      const bountyId = parsed.value.metadata?.jyi_bounty_id;

      return {
        kind: "refund_failed",
        bountyId: bountyId && Schema.is(Uuid)(bountyId) ? bountyId : null,
        paymentIntentId: parsed.value.payment_intent,
      } satisfies BountyStripeWebhookEvent;
    }

    return { kind: "ignored" } satisfies BountyStripeWebhookEvent;
  }

  return { kind: "ignored" } satisfies BountyStripeWebhookEvent;
});

const PlatformAccountResponse = Schema.Struct({
  id: Schema.String,
  payouts_enabled: Schema.optionalKey(Schema.Boolean),
  capabilities: Schema.optionalKey(
    Schema.Struct({
      transfers: Schema.optionalKey(Schema.String),
    }),
  ),
});

const WebhookEndpointList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      url: Schema.optionalKey(Schema.String),
      status: Schema.optionalKey(Schema.String),
      connect: Schema.optionalKey(Schema.Boolean),
      application: Schema.optionalKey(Schema.NullOr(Schema.String)),
      enabled_events: Schema.Array(Schema.String),
    }),
  ),
});

function isBountyConnectWebhookUrl(url: string | undefined): boolean {
  return (
    url !== undefined && url.startsWith("https://") && url.endsWith("/api/webhooks/stripe-connect")
  );
}

interface ConnectReadinessResult {
  readonly enabled: boolean;
  readonly ready: boolean;
  readonly reasons: readonly string[];
}

/**
 * Verifies that Stripe Connect is configured and ready for puller onboarding when enabled. It runs on a
 * schedule and only alerts: no deploy waits for it.
 * Emits a UTC-day deduplicated `bounty.connect_unready` ops webhook whenever a check fails.
 */
export const checkBountyStripeConnectReadiness = Effect.gen(function* () {
  const secret = yield* bountyStripeConnectSecret;

  if (Option.isNone(secret))
    return { enabled: false, ready: true, reasons: [] } satisfies ConnectReadinessResult;

  const utcDay = new Date(yield* Clock.currentTimeMillis).toISOString().slice(0, 10);

  const reportUnready = (reasons: readonly string[]) =>
    Effect.logError("Bounty Stripe Connect readiness check failed", { utcDay, reasons }).pipe(
      Effect.andThen(
        emitOpsWebhook({
          event: "bounty.connect_unready",
          key: `connect_unready:cron:${utcDay}`,
          data: { source: "readiness_check", reasons },
        }),
      ),
      Effect.as({ enabled: true, ready: false, reasons } satisfies ConnectReadinessResult),
    );

  const loaded = yield* bountyStripeConnectSettings.pipe(Effect.result);

  if (Result.isFailure(loaded)) {
    const failure = loaded.failure;

    const reason =
      failure instanceof BountyStripeError
        ? `Stripe Connect config check failed (${failure.operation})`
        : "Stripe Connect config could not be read";

    return yield* reportUnready([reason]);
  }

  const connect = loaded.success;

  if (!connect)
    return { enabled: false, ready: true, reasons: [] } satisfies ConnectReadinessResult;

  const reasons: string[] = [];

  if (!connect.connectWebhookSecret) {
    reasons.push("JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET is missing or invalid");
  }

  const accountWire = yield* connectStripeRequest(connect, "account").pipe(Effect.result);

  if (Result.isFailure(accountWire)) {
    const failure = accountWire.failure;

    // Restricted keys may omit platform account read scope; avoid false unready alerts on 403.
    if (failure instanceof BountyStripeError && failure.status === 403) {
      yield* Effect.logInfo("Skipped GET /v1/account in readiness check (restricted key 403)");
    } else {
      reasons.push(
        failure instanceof BountyStripeError
          ? `GET /v1/account failed (${failure.status ?? failure.operation})`
          : "GET /v1/account timed out",
      );
    }
  } else {
    const account = Schema.decodeUnknownOption(PlatformAccountResponse)(accountWire.success);

    if (Option.isNone(account)) {
      reasons.push("GET /v1/account returned an unexpected payload");
    } else {
      if (account.value.payouts_enabled !== true) {
        reasons.push("Stripe platform account payouts_enabled is not true");
      }

      if (account.value.capabilities?.transfers !== "active") {
        reasons.push(
          `Stripe platform account transfers capability is ${account.value.capabilities?.transfers ?? "missing"}`,
        );
      }
    }
  }

  const endpointsWire = yield* connectStripeRequest(connect, "webhook_endpoints?limit=100").pipe(
    Effect.result,
  );

  if (Result.isFailure(endpointsWire)) {
    const failure = endpointsWire.failure;

    // Restricted keys may omit webhook_endpoints read scope; still require connectWebhookSecret above.
    if (!(failure instanceof BountyStripeError && failure.status === 403)) {
      reasons.push(
        failure instanceof BountyStripeError
          ? `GET /v1/webhook_endpoints failed (${failure.status ?? failure.operation})`
          : "GET /v1/webhook_endpoints timed out",
      );
    }
  } else {
    const endpoints = Schema.decodeUnknownOption(WebhookEndpointList)(endpointsWire.success);

    if (Option.isNone(endpoints)) {
      reasons.push("GET /v1/webhook_endpoints returned an unexpected payload");
    } else {
      const hasConnectEndpoint = endpoints.value.data.some(
        (endpoint) =>
          (endpoint.connect === true || Boolean(endpoint.application)) &&
          endpoint.status === "enabled" &&
          isBountyConnectWebhookUrl(endpoint.url) &&
          (endpoint.enabled_events.includes("account.updated") ||
            endpoint.enabled_events.includes("*")),
      );

      if (!hasConnectEndpoint) {
        reasons.push(
          "No enabled Stripe Connect webhook endpoint for /api/webhooks/stripe-connect subscribing to account.updated was found",
        );
      }

      const platformEvents = endpoints.value.data
        .filter(
          (endpoint) =>
            endpoint.connect !== true &&
            !endpoint.application &&
            endpoint.status === "enabled" &&
            isBountyConnectWebhookUrl(endpoint.url),
        )
        .flatMap((endpoint) => endpoint.enabled_events);

      for (const event of ["charge.dispute.created", "charge.dispute.funds_withdrawn"])
        if (!platformEvents.includes(event) && !platformEvents.includes("*"))
          reasons.push(
            `No enabled platform webhook endpoint for /api/webhooks/stripe-connect subscribing to ${event} was found, so disputes could go unnoticed`,
          );
    }
  }

  // Nothing else reads disputes until the first one is won, and by then a payout waits for it.
  const disputesWire = yield* connectStripeRequest(connect, "disputes?limit=1").pipe(Effect.result);

  if (Result.isFailure(disputesWire)) {
    const failure = disputesWire.failure;

    reasons.push(
      failure instanceof BountyStripeError
        ? `GET /v1/disputes failed (${failure.status ?? failure.operation}), so a payout after a won dispute would stay blocked`
        : "GET /v1/disputes timed out",
    );
  }

  if (reasons.length > 0) return yield* reportUnready(reasons);

  return { enabled: true, ready: true, reasons: [] } satisfies ConnectReadinessResult;
});
