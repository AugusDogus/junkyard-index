import type { ViewerService } from "./infrastructure/account-worker.ts";
import { sessionCookie } from "./account/guest-route.ts";
import { Effect, Schema } from "effect";

export type SearchViewer = "guest" | "free" | "lite" | "full" | "unconfirmed";

class AccessUnavailable extends Schema.TaggedError<AccessUnavailable>()("AccessUnavailable", {}) {}

export const resolveSearchViewer = Effect.fnUntraced(function* (
  hostname: string,
  header: string | undefined,
  account: Pick<ViewerService, "billingOverview">,
  productionWrites = false,
): Effect.fn.Return<SearchViewer, AccessUnavailable> {
  const cookie = sessionCookie(header);

  if (!cookie) return "guest";

  if (
    !productionWrites &&
    ["junkyardindex.com", "www.junkyardindex.com"].includes(hostname.replace(/\.$/u, ""))
  )
    return yield* new AccessUnavailable();

  const state = yield* account
    .billingOverview(cookie)
    .pipe(Effect.mapError(() => new AccessUnavailable()));

  switch (state) {
    case null:
      return "guest";
    case "none":
    case "stripe-checkout":
    case "checkout-paused":
    case "needs_attention":
      return "free";
    case "active-lite":
      return "lite";
    case "active-full":
      return "full";
    case "unavailable":
      return "unconfirmed";
  }
});
