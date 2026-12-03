import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod/v4";
import { ARIO_CUSTOMER_YARDS } from "./autorecycler-ario-yards";
import { observeNativeSocket } from "./native-socket-observation";
import { ordinaryProviderDigest as hash } from "./ordinary-provider-archive";

export type ArioOrdinaryAttempt = {
  trace: ReturnType<typeof observeNativeSocket<Response>>["trace"];
  requestSha256: string;
  yards: readonly string[];
  offset: number | null;
  challenge?: boolean;
};

export const arioOrdinaryObservations = new AsyncLocalStorage<
  ArioOrdinaryAttempt[]
>();

const rankRequest = z.object({
  yard_list: z.array(z.string()).min(1).max(ARIO_CUSTOMER_YARDS.length),
  item_rank_offset: z.int().nonnegative(),
});

export function observeArioOrdinaryRequest(
  url: string,
  init: RequestInit,
  send: () => Promise<Response>,
) {
  const scoped = arioOrdinaryObservations.getStore();
  if (!scoped) return send();

  const method = init.method === "POST" ? "POST" : "GET";
  const body = typeof init.body === "string" ? init.body : "";
  const rank = method === "POST" ? parseRankRequest(body) : null;
  const { trace, result } = observeNativeSocket(
    new URL(url).href,
    method,
    send,
  );
  const attempt: ArioOrdinaryAttempt = {
    trace,
    requestSha256: hash(body),
    yards: rank?.yard_list ?? [],
    offset: rank?.item_rank_offset ?? null,
  };
  scoped.push(attempt);

  return result.then((response) => {
    attempt.challenge =
      response.headers.get("x-vercel-mitigated") === "challenge";
    return response;
  });
}

function parseRankRequest(body: string) {
  try {
    const rank = rankRequest.safeParse(JSON.parse(body));
    return rank.success ? rank.data : null;
  } catch {
    return null;
  }
}
