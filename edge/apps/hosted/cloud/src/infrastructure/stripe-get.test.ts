import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Redacted, Result } from "effect";
import {
  BountyStripeError,
  bountyConnectWebhookSecretKey,
  bountyStripeConnectKey,
  checkBountyStripeConnectReadiness,
  createEscrowCheckoutSession,
  createExpressAccount,
  createOnboardingLink,
  expireCheckoutSession,
  fetchExpressAccountStatus,
  findExpressAccountByUserId,
  readCheckoutContact,
  refundEscrowPayment,
  releasePullerTransfer,
  type BountyStripeConnect,
} from "../bounties/stripe-connect.ts";
import {
  checkoutPrice,
  stripeRequest,
  StripeUnavailable,
  type StripeBilling,
} from "../subscriptions/stripe.ts";
import {
  STRIPE_API_VERSION,
  isTransientStripeStatus,
  stripeGet,
  type StripeTransport,
} from "./stripe-get.ts";

const makeTrackedResponse = (body: string, status: number, headers?: Record<string, string>) => {
  let didCancel = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
    cancel() {
      didCancel = true;
    },
  });

  return {
    response: new Response(stream, {
      status,
      ...(headers ? { headers } : undefined),
    }),
    cancelled: () => didCancel,
  };
};

test("stripeGet recovers on transient 429/500/502/503/504 and network resets, cancelling discarded bodies", async () => {
  for (const status of [429, 500, 502, 503, 504] as const) {
    const delays: number[] = [];
    const tracked: Array<{ readonly cancelled: () => boolean }> = [];
    const seenMethods: string[] = [];
    let attempts = 0;

    const transport: StripeTransport = async (url, init) => {
      attempts += 1;
      seenMethods.push(init.method ?? "");
      expect(url.href).toBe("https://api.stripe.com/v1/prices/price_1");
      expect(init.body).toBeNull();
      expect(init.redirect).toBe("manual");
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBe("Bearer sk_test_secret");
      expect(headers.get("stripe-version")).toBe(STRIPE_API_VERSION);

      if (attempts <= 2) {
        const entry = makeTrackedResponse(`transient ${status}`, status);
        tracked.push(entry);

        return entry.response;
      }

      const ok = makeTrackedResponse('{"ok":true}', 200);
      tracked.push(ok);

      return ok.response;
    };

    const response = await stripeGet({
      transport,
      token: Redacted.make("sk_test_secret"),
      path: "prices/price_1",
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(attempts).toBe(3);
    expect(seenMethods).toEqual(["GET", "GET", "GET"]);
    expect(delays).toEqual([150, 350]);
    expect(tracked[0]?.cancelled()).toBe(true);
    expect(tracked[1]?.cancelled()).toBe(true);
    expect(tracked[2]?.cancelled()).toBe(false);
  }

  // Network/transport throw recovery on attempt 3
  const netDelays: number[] = [];
  let netAttempts = 0;

  const netResponse = await stripeGet({
    transport: async () => {
      netAttempts += 1;

      if (netAttempts === 1) throw new Error("connection reset");

      if (netAttempts === 2) throw new TypeError("fetch failed");

      return Response.json({ recovered: true });
    },
    token: Redacted.make("sk_test_secret"),
    path: "account",
    sleep: async (ms) => {
      netDelays.push(ms);
    },
  });

  expect(netResponse.status).toBe(200);
  expect(await netResponse.json()).toEqual({ recovered: true });
  expect(netAttempts).toBe(3);
  expect(netDelays).toEqual([150, 350]);
});

test("stripeGet parses Retry-After seconds and HTTP-dates, caps at 1000ms, and falls back on invalid/zero/past values", async () => {
  const fixedNow = Date.parse("2027-01-02T12:00:00.000Z");

  const cases: readonly (readonly [string | null, number])[] = [
    ["1", 1_000],
    ["45", 1_000],
    ["0", 150],
    ["-5", 150],
    ["not-a-date", 150],
    ["Sat, 02 Jan 2027 11:59:55 GMT", 150],
    ["Sat, 02 Jan 2027 12:00:01 GMT", 1_000],
    ["Sat, 02 Jan 2027 12:05:00 GMT", 1_000],
  ];

  for (const [header, expectedDelay] of cases) {
    const delays: number[] = [];
    let attempts = 0;

    const response = await stripeGet({
      transport: async () => {
        attempts += 1;

        if (attempts === 1) {
          return new Response("rate limited", {
            status: 429,
            ...(header !== null ? { headers: { "retry-after": header } } : undefined),
          });
        }

        return Response.json({ ok: true });
      },
      token: Redacted.make("sk_test_secret"),
      path: "subscriptions?limit=1",
      now: () => fixedNow,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(response.status).toBe(200);
    expect(delays).toEqual([expectedDelay]);
  }

  // HTTP-date 600ms in the future honors the sub-second value without exceeding 1s cap
  const subSecondDelays: number[] = [];
  let subAttempts = 0;

  await stripeGet({
    transport: async () => {
      subAttempts += 1;

      if (subAttempts === 1) {
        return new Response("slow down", {
          status: 503,
          headers: { "retry-after": "Sat, 02 Jan 2027 12:00:01 GMT" },
        });
      }

      return Response.json({ ok: true });
    },
    token: Redacted.make("sk_test_secret"),
    path: "subscriptions?limit=1",
    now: () => Date.parse("2027-01-02T12:00:00.400Z"),
    sleep: async (ms) => {
      subSecondDelays.push(ms);
    },
  });

  expect(subSecondDelays).toEqual([600]);
});

test("stripeGet never retries non-rate-limit 4xx errors and preserves final error body on exhaustion", async () => {
  for (const status of [400, 401, 402, 403, 404, 409, 422] as const) {
    expect(isTransientStripeStatus(status)).toBe(false);
    let attempts = 0;
    const delays: number[] = [];
    const tracked = makeTrackedResponse(`{"error":{"message":"client ${status}"}}`, status);

    const response = await stripeGet({
      transport: async () => {
        attempts += 1;

        return tracked.response;
      },
      token: Redacted.make("sk_test_secret"),
      path: "accounts/acct_1",
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(attempts).toBe(1);
    expect(delays).toEqual([]);
    expect(response.status).toBe(status);
    expect(tracked.cancelled()).toBe(false);
    expect(await response.text()).toContain(`client ${status}`);
  }

  // Exhausted transient HTTP failures return the final attempt's unread response and cancel prior bodies
  const tracked: Array<{ readonly cancelled: () => boolean }> = [];
  const delays: number[] = [];
  let attempts = 0;

  const exhausted = await stripeGet({
    transport: async () => {
      attempts += 1;
      const entry = makeTrackedResponse(`{"error":{"message":"attempt ${attempts}"}}`, 502);
      tracked.push(entry);

      return entry.response;
    },
    token: Redacted.make("sk_test_secret"),
    path: "accounts/acct_1",
    sleep: async (ms) => {
      delays.push(ms);
    },
  });

  expect(attempts).toBe(3);
  expect(delays).toEqual([150, 350]);
  expect(exhausted.status).toBe(502);
  expect(tracked[0]?.cancelled()).toBe(true);
  expect(tracked[1]?.cancelled()).toBe(true);
  expect(tracked[2]?.cancelled()).toBe(false);
  expect(await exhausted.text()).toContain("attempt 3");

  // Exhausted transport throws rethrow the final error after 3 total attempts
  const netDelays: number[] = [];
  let netAttempts = 0;

  await expect(
    stripeGet({
      transport: async () => {
        netAttempts += 1;
        throw new Error(`reset-${netAttempts}`);
      },
      token: Redacted.make("sk_test_secret"),
      path: "accounts/acct_1",
      sleep: async (ms) => {
        netDelays.push(ms);
      },
    }),
  ).rejects.toThrow("reset-3");

  expect(netAttempts).toBe(3);
  expect(netDelays).toEqual([150, 350]);
});

test("stripeGet never retries pre-aborted, transport-aborted, or mid-backoff-aborted requests", async () => {
  // 1. Pre-aborted signal makes 0 transport calls
  const preAborted = new AbortController();
  preAborted.abort(new Error("caller timed out"));
  let preCalls = 0;

  await expect(
    stripeGet({
      transport: async () => {
        preCalls += 1;

        return Response.json({});
      },
      token: Redacted.make("sk_test_secret"),
      path: "account",
      signal: preAborted.signal,
    }),
  ).rejects.toThrow("caller timed out");
  expect(preCalls).toBe(0);

  // 2. AbortError thrown by transport is not retried
  let abortErrCalls = 0;

  await expect(
    stripeGet({
      transport: async () => {
        abortErrCalls += 1;
        throw new DOMException("aborted by runtime", "AbortError");
      },
      token: Redacted.make("sk_test_secret"),
      path: "account",
      sleep: async () => {
        throw new Error("sleep should not be called");
      },
    }),
  ).rejects.toThrow("aborted by runtime");
  expect(abortErrCalls).toBe(1);

  // 3. Aborting during backoff sleep rejects immediately with no second attempt
  const midController = new AbortController();
  let midCalls = 0;

  const pending = stripeGet({
    transport: async () => {
      midCalls += 1;
      setTimeout(() => midController.abort(new Error("cancelled during backoff")), 10);

      return new Response("unavailable", { status: 503 });
    },
    token: Redacted.make("sk_test_secret"),
    path: "account",
    signal: midController.signal,
  });

  await expect(pending).rejects.toThrow("cancelled during backoff");
  expect(midCalls).toBe(1);
});

const billingWith = (transport: StripeTransport): StripeBilling => ({
  token: Redacted.make("sk_test_billing_secret_do_not_leak"),
  webhookSecret: Redacted.make("whsec_billing"),
  portalConfiguration: "bpc_1",
  live: false,
  checkout: true,
  prices: {
    liteMonthly: "price_L1",
    liteAnnual: "price_L2",
    fullMonthly: "price_F1",
    fullAnnual: "price_F2",
  },
  transport,
});

const connectWith = (transport: StripeTransport): BountyStripeConnect => ({
  token: Redacted.make("sk_test_connect_secret_do_not_leak"),
  webhookSecret: Redacted.make("whsec_connect"),
  connectWebhookSecret: Redacted.make("whsec_connect_acct"),
  live: false,
  enabled: true,
  transport,
});

test("stripeRequest retries transient GETs and NEVER retries POST or DELETE mutations", async () => {
  // GET checkoutPrice recovers from 502 then 429
  let getAttempts = 0;

  const recoveredPrice = await Effect.runPromise(
    checkoutPrice(
      billingWith(async () => {
        getAttempts += 1;

        if (getAttempts === 1) return new Response("bad gateway", { status: 502 });

        if (getAttempts === 2) return new Response("rate limited", { status: 429 });

        return Response.json({
          id: "price_L1",
          active: true,
          livemode: false,
          billing_scheme: "per_unit",
          currency: "usd",
          unit_amount: 300,
          unit_amount_decimal: "300",
          transform_quantity: null,
          tax_behavior: "exclusive",
          recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
        });
      }),
      { tier: "lite", interval: "monthly" },
    ),
  );

  expect(recoveredPrice).toBe("price_L1");
  expect(getAttempts).toBe(3);

  // Exhausted GET preserves exact final httpStatus and cancels error body
  let exhaustedAttempts = 0;
  const finalTracked = makeTrackedResponse("still unavailable", 503);

  const exhausted = await Effect.runPromise(
    stripeRequest(
      billingWith(async () => {
        exhaustedAttempts += 1;

        return exhaustedAttempts < 3
          ? new Response("gateway error", { status: 502 })
          : finalTracked.response;
      }),
      "subscriptions?customer=cus_1&limit=100",
    ).pipe(Effect.result),
  );

  expect(exhaustedAttempts).toBe(3);
  expect(finalTracked.cancelled()).toBe(true);
  expect(Result.isFailure(exhausted)).toBe(true);

  if (Result.isFailure(exhausted)) {
    expect(exhausted.failure).toBeInstanceOf(StripeUnavailable);

    if (exhausted.failure instanceof StripeUnavailable) {
      expect(exhausted.failure.operation).toBe("subscriptions");
      expect(exhausted.failure.httpStatus).toBe(503);
    }
  }

  // POST and DELETE are NEVER retried on 500/502/503/504/429 or network reset
  for (const methodInput of [new URLSearchParams({ customer: "cus_1" }), "DELETE"] as const) {
    for (const outcome of [
      () => Promise.resolve(new Response("down", { status: 503 })),
      () => Promise.resolve(new Response("bad gateway", { status: 502 })),
      () => Promise.resolve(new Response("rate limited", { status: 429 })),
      () => Promise.reject(new Error("connection reset")),
    ]) {
      let calls = 0;

      const res = await Effect.runPromise(
        stripeRequest(
          billingWith(async (_url, init) => {
            calls += 1;
            expect(init.method).toBe(methodInput === "DELETE" ? "DELETE" : "POST");

            return outcome();
          }),
          "subscriptions/sub_1",
          methodInput,
          methodInput === "DELETE" ? undefined : "idem-key-1",
        ).pipe(Effect.result),
      );

      expect(calls).toBe(1);
      expect(Result.isFailure(res)).toBe(true);
    }
  }
});

test("Stripe Connect retries transient GETs across status, lookup, handoff, and readiness while NEVER retrying POSTs", async () => {
  // 1. GET fetchExpressAccountStatus recovers from 503 + connection reset
  let statusCalls = 0;

  const payoutStatus = await Effect.runPromise(
    fetchExpressAccountStatus(
      connectWith(async () => {
        statusCalls += 1;

        if (statusCalls === 1) return new Response("unavailable", { status: 503 });

        if (statusCalls === 2) throw new Error("socket hang up");

        return Response.json({
          id: "acct_1Recovered",
          details_submitted: true,
          payouts_enabled: true,
          capabilities: { transfers: "active" },
        });
      }),
      "acct_1Recovered",
    ),
  );

  expect(payoutStatus).toBe("enabled");
  expect(statusCalls).toBe(3);

  // 2. GET findExpressAccountByUserId recovers from 429
  let listCalls = 0;

  const found = await Effect.runPromise(
    findExpressAccountByUserId(
      connectWith(async () => {
        listCalls += 1;

        if (listCalls === 1) return new Response("slow down", { status: 429 });

        return Response.json({
          data: [
            {
              id: "acct_1FoundUser",
              details_submitted: false,
              payouts_enabled: false,
              metadata: { jyi_user_id: "puller-42" },
            },
          ],
          has_more: false,
        });
      }),
      "puller-42",
    ),
  );

  expect(found).toEqual({ accountId: "acct_1FoundUser", payoutStatus: "pending" });
  expect(listCalls).toBe(2);

  // 3. GET readCheckoutContact exhausts 503 without leaking API key or buyer PII
  let contactCalls = 0;

  const contactFail = await Effect.runPromise(
    readCheckoutContact(
      connectWith(async () => {
        contactCalls += 1;

        return Response.json(
          {
            error: {
              type: "api_error",
              code: "backend_down",
              message: "Cannot read 999 Secret St for buyer@secret.invalid",
            },
          },
          { status: 503 },
        );
      }),
      "pi_secret_1",
    ).pipe(Effect.result),
  );

  expect(contactCalls).toBe(3);
  expect(Result.isFailure(contactFail)).toBe(true);

  if (Result.isFailure(contactFail)) {
    expect(contactFail.failure).toBeInstanceOf(BountyStripeError);

    if (contactFail.failure instanceof BountyStripeError) {
      expect(contactFail.failure.status).toBe(503);
      expect(contactFail.failure.type).toBe("api_error");
      expect(contactFail.failure.code).toBe("backend_down");
      expect(contactFail.failure.detail).toBeUndefined();
    }

    const serialized = JSON.stringify(contactFail.failure) + String(contactFail.failure);
    expect(serialized).not.toContain("999 Secret St");
    expect(serialized).not.toContain("buyer@secret.invalid");
    expect(serialized).not.toContain("sk_test_connect_secret_do_not_leak");
  }

  // 4. Exhausted Connect GET propagates exact final status/type/code/detail
  let exhaustedStatusCalls = 0;

  const exhaustedConnect = await Effect.runPromise(
    fetchExpressAccountStatus(
      connectWith(async () => {
        exhaustedStatusCalls += 1;

        return Response.json(
          {
            error: {
              type: "api_error",
              code: "stripe_overloaded",
              message: `Overloaded on attempt ${exhaustedStatusCalls}`,
            },
          },
          { status: 504 },
        );
      }),
      "acct_1Exhausted",
    ).pipe(Effect.result),
  );

  expect(exhaustedStatusCalls).toBe(3);
  expect(Result.isFailure(exhaustedConnect)).toBe(true);

  if (Result.isFailure(exhaustedConnect) && exhaustedConnect.failure instanceof BountyStripeError) {
    expect(exhaustedConnect.failure.status).toBe(504);
    expect(exhaustedConnect.failure.type).toBe("api_error");
    expect(exhaustedConnect.failure.code).toBe("stripe_overloaded");
    expect(exhaustedConnect.failure.detail).toBe("HTTP 504: Overloaded on attempt 3");
  }

  // 5. Connect readiness check recovers when GET /v1/account, /v1/webhook_endpoints, and /v1/disputes each blip once
  const originalFetch = globalThis.fetch;
  const readinessCounts = new Map<string, number>();

  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const count = (readinessCounts.get(url.pathname) ?? 0) + 1;
      readinessCounts.set(url.pathname, count);

      if (count === 1) return new Response("transient blip", { status: 502 });

      if (url.pathname === "/v1/account") {
        return Response.json({
          id: "acct_platform",
          payouts_enabled: true,
          capabilities: { transfers: "active" },
        });
      }

      if (url.pathname === "/v1/webhook_endpoints") {
        return Response.json({
          data: [
            {
              url: "https://junkyardindex.com/api/webhooks/stripe-connect",
              status: "enabled",
              application: "ca_connect",
              enabled_events: ["account.updated"],
            },
            {
              url: "https://junkyardindex.com/api/webhooks/stripe-connect",
              status: "enabled",
              application: null,
              enabled_events: ["charge.dispute.created", "charge.dispute.funds_withdrawn"],
            },
          ],
        });
      }

      return Response.json({ data: [] });
    },
    { preconnect: originalFetch.preconnect },
  );

  try {
    const readiness = await Effect.runPromise(
      checkBountyStripeConnectReadiness.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              JUNKYARD_PRODUCTION_WRITES: "false",
              [bountyStripeConnectKey]: JSON.stringify({
                secretKey: "sk_test_readiness_key",
                webhookSecret: "whsec_platform",
                enabled: true,
              }),
              [bountyConnectWebhookSecretKey]: "whsec_connect_endpoint",
            }),
          ),
        ),
      ),
    );

    expect(readiness).toEqual({ enabled: true, ready: true, reasons: [] });
    expect(readinessCounts.get("/v1/account")).toBe(2);
    expect(readinessCounts.get("/v1/webhook_endpoints")).toBe(2);
    expect(readinessCounts.get("/v1/disputes")).toBe(2);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 6. Connect POST mutations are NEVER retried on transient 503/502/429/network reset
  const postCases: ReadonlyArray<{
    readonly name: string;
    readonly run: (connect: BountyStripeConnect) => Effect.Effect<unknown, unknown>;
  }> = [
    {
      name: "POST accounts",
      run: (connect) =>
        createExpressAccount(connect, { userId: "u-1", email: "puller@example.invalid" }),
    },
    {
      name: "POST account_links",
      run: (connect) =>
        createOnboardingLink(connect, {
          accountId: "acct_1Test",
          origin: "https://junkyardindex.com",
        }),
    },
    {
      name: "POST checkout/sessions",
      run: (connect) =>
        createEscrowCheckoutSession(connect, {
          bountyId: "11111111-1111-4111-8111-111111111111",
          attempt: "1",
          partName: "Headlight",
          vehicleLabel: "2018 BMW 330i",
          buyerEmail: "buyer@example.invalid",
          bountyCents: 20_000,
          shippingCents: 0,
          platformFeeCents: 3_000,
          pullerPayoutCents: 17_000,
          deliveryMethod: "pickup",
          origin: "https://junkyardindex.com",
        }),
    },
    {
      name: "POST checkout/sessions/:id/expire",
      run: (connect) => expireCheckoutSession(connect, "cs_test_1"),
    },
    {
      name: "POST transfers",
      run: (connect) =>
        releasePullerTransfer(connect, {
          bountyId: "11111111-1111-4111-8111-111111111111",
          destinationAccountId: "acct_1Test",
          amountCents: 17_000,
          paymentIntentId: "pi_test_1",
        }),
    },
    {
      name: "POST refunds",
      run: (connect) =>
        refundEscrowPayment(connect, {
          bountyId: "11111111-1111-4111-8111-111111111111",
          paymentIntentId: "pi_test_1",
        }),
    },
  ];

  for (const postCase of postCases) {
    let postCalls = 0;

    const result = await Effect.runPromise(
      postCase
        .run(
          connectWith(async (url, init) => {
            if (init.method === "GET" && url.pathname === "/v1/payment_intents/pi_test_1") {
              return Response.json({
                id: "pi_test_1",
                latest_charge: {
                  id: "ch_test_1",
                  amount: 20_000,
                  amount_refunded: 0,
                  disputed: false,
                  refunds: { data: [] },
                },
              });
            }

            expect(init.method).toBe("POST");
            postCalls += 1;

            return new Response("temporary outage", { status: 503 });
          }),
        )
        .pipe(Effect.result),
    );

    expect(postCalls).toBe(1);
    expect(Result.isFailure(result)).toBe(true);
  }
});
