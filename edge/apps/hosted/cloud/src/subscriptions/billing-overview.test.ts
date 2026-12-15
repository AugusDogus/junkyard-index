import { describe, expect, test } from "bun:test";
import { Effect, Redacted } from "effect";
import { readBillingOverview } from "./billing-overview.ts";

const secret = Redacted.make(
  JSON.stringify({
    token: "fixture",
    liteMonthly: "L1",
    liteAnnual: "L2",
    fullMonthly: "F1",
    fullAnnual: "F2",
    legacyFull: "legacy",
  }),
);

const customer = (ids: readonly string[]) => ({
  active_subscriptions: ids.map((product_id) => ({ product_id })),
});

const page = (status: string, pages = 1) => ({
  items: [{ product_id: "L2", status }],
  pagination: { max_page: pages },
});

const judge = async (states: readonly unknown[]) => {
  const calls: string[] = [];

  const read = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://sandbox-api.polar.sh");
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
    expect(init?.method ?? "GET").toBe("GET");
    calls.push(url.pathname + url.search);

    return Response.json(states[calls.length - 1] ?? null);
  };

  const overview = await Effect.runPromise(
    readBillingOverview("owner / 2", secret, read).pipe(
      Effect.catch(() => Effect.succeed("unavailable" as const)),
    ),
  );

  expect(calls[0]).toBe("/v1/customers/external/owner%20%2F%202/state");

  return { overview, calls };
};

describe("Polar subscription reads", () => {
  test("all active products must be recognized and legacy subscribers retain full", async () => {
    expect((await judge([customer(["L1", "legacy"])])).overview).toBe("active-full");
    expect((await judge([customer(["L2"])])).overview).toBe("active-lite");
    expect((await judge([customer(["F2", "unknown"])])).overview).toBe("unavailable");
  });
  test("recoverable charges on later pages block a second checkout", async () => {
    const result = await judge([customer([]), page("unpaid", 2), page("past_due", 2)]);
    expect(result.overview).toBe("needs_attention");
    expect(result.calls.length).toBe(3);
    const url = new URL(result.calls[2] ?? "", "https://sandbox-api.polar.sh");
    expect(url.searchParams.get("external_customer_id")).toBe("owner / 2");
    expect(url.searchParams.getAll("product_id")).toEqual(["F1", "F2", "legacy", "L1", "L2"]);
    expect(url.searchParams.get("page")).toBe("2");
  });
  test("terminal subscriptions allow comparison and malformed states remain unavailable", async () => {
    expect((await judge([customer([]), page("canceled")])).overview).toBe("none");
    expect((await judge([customer([]), page("new-provider-state")])).overview).toBe("unavailable");
    expect((await judge([{ active_subscriptions: null }])).overview).toBe("unavailable");
  });
  test("a 404 customer lookup means a free account with no Polar record yet", async () => {
    const read = async (input: RequestInfo | URL) => {
      const url = new URL(String(input));

      if (url.pathname.endsWith("/state")) return new Response("Not Found", { status: 404 });

      return new Response("Unexpected call", { status: 500 });
    };

    const overview = await Effect.runPromise(
      readBillingOverview("new-user", secret, read).pipe(
        Effect.catch(() => Effect.succeed("unavailable" as const)),
      ),
    );

    expect(overview).toBe("none");
  });
});

test("Stripe checkout waits for open Polar sessions and recoverable payments", async () => {
  const calls: URL[] = [];

  const check = (pending: boolean, status: string) =>
    Effect.runPromise(
      readBillingOverview(
        "buyer",
        secret,
        async (url) => {
          calls.push(url);

          if (url.pathname.endsWith("/state")) return Response.json(customer([]));

          if (url.pathname === "/v1/checkouts/")
            return Response.json({ items: pending ? [{}] : [] });

          return Response.json(page(status));
        },
        { stripeLive: false },
      ),
    );

  expect(await check(true, "canceled")).toBe("unavailable");
  expect(calls[1]?.searchParams.getAll("status")).toEqual(["open", "confirmed"]);
  expect(calls[1]?.searchParams.get("external_customer_id")).toBe("buyer");
  expect(await check(false, "past_due")).toBe("needs_attention");
  expect(await check(false, "canceled")).toBe("none");
});

test("only a documented missing Polar customer can proceed through the other billing checks", async () => {
  const read = (error: string) =>
    Effect.runPromise(
      readBillingOverview(
        "new",
        secret,
        async (url) =>
          url.pathname.endsWith("/state")
            ? Response.json({ error }, { status: 404 })
            : Response.json({ items: [], pagination: { max_page: 1 } }),
        { stripeLive: false },
      ),
    );

  expect(await read("ResourceNotFound")).toBe("none");
  await expect(read("UnknownRoute")).rejects.toThrow();
});

test("a sandbox Polar read cannot authorize live Stripe checkout", async () => {
  const result = await Effect.runPromise(
    readBillingOverview("buyer", secret, async () => Response.error(), { stripeLive: true }),
  );

  expect(result).toBe("unavailable");
});
