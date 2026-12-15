import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { BillingOverview } from "./subscriptions/billing-overview.ts";
import { resolveSearchViewer } from "./dashboard-viewer.ts";

test("search authority comes from the session and verified billing state", async () => {
  const cookie = "__Secure-better-auth.session_token=fixture";

  const resolve = (
    header: string | undefined,
    state: BillingOverview | null,
    hostname = "private.example",
    productionWrites = false,
  ) =>
    Effect.runPromise(
      resolveSearchViewer(
        hostname,
        header,
        {
          billingOverview: (provided) => {
            expect(provided).toBe(cookie);

            return Effect.succeed(state);
          },
        },
        productionWrites,
      ),
    );

  for (const header of [undefined, "tier=full", cookie + "; " + cookie])
    expect(await resolve(header, "active-full")).toBe("guest");

  for (const [state, viewer] of [
    [null, "guest"],
    ["none", "free"],
    ["stripe-checkout", "free"],
    ["checkout-paused", "free"],
    ["needs_attention", "free"],
    ["active-lite", "lite"],
    ["active-full", "full"],
  ] as const)
    expect(await resolve("tier=full; " + cookie, state)).toBe(viewer);
  expect(await resolve(cookie, "unavailable")).toBe("unconfirmed");
  await expect(resolve(cookie, "active-full", "junkyardindex.com", false)).rejects.toThrow();
  expect(await resolve(cookie, "active-full", "junkyardindex.com", true)).toBe("full");
});
