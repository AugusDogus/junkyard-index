import {
  FIRST_SEARCH_WINDOW,
  NEXT_SEARCH_WINDOW,
  type SearchWindowStart,
} from "~/lib/search-observation-period";
import { boundedText, HourUnavailable } from "./search-hour-transfer";
import { fixedToken } from "./rewrite-observation-auth";
import { z } from "zod/v4";
import { windowExpiry, windowEnd, buyerBounds } from "./search-hour-log";
import { type HourKind, type ProjectStore } from "./search-hour-store";
import { captureSearchHour, type ProjectReaders } from "./search-hour-capture";

const hourRequest = z.strictObject({
  index: z.number().int().min(0).max(47),
  windowStart: z.literal(NEXT_SEARCH_WINDOW).optional(),
});

type SourceRoles = { first?: string; next?: string };
export function sourceHourRoles(
  kind: HourKind,
  config: NodeJS.ProcessEnv = process.env,
): SourceRoles {
  if (config.VERCEL_ENV !== "production") return {};
  const buyer = config.BUYER_HOUR_EXPORT_TOKEN_SHA256,
    ssr = config.SSR_HOUR_EXPORT_TOKEN_SHA256,
    nextBuyer = config.BUYER_HOUR_EXPORT_NEXT_TOKEN_SHA256,
    nextSsr = config.SSR_HOUR_EXPORT_NEXT_TOKEN_SHA256;
  const next = kind === "buyer" ? nextBuyer : nextSsr;
  // A duplicated verifier must never extend a legacy role or share a new role.
  const otherRoles = [
    buyer,
    ssr,
    kind === "buyer" ? nextSsr : nextBuyer,
    config.OBSERVATION_RECEIPT_TOKEN_SHA256,
    config.CANDIDATE_RELAY_TOKEN_SHA256,
    config.OBSERVATION_RECEIPT_TOKEN_SHA256_DEC03,
    config.CANDIDATE_RELAY_TOKEN_SHA256_DEC03,
    config.BRISTOL_LOG_PROBE_TOKEN_SHA256,
  ];
  return {
    first: kind === "buyer" ? buyer : ssr,
    next: otherRoles.includes(next) ? undefined : next,
  };
}
const headers = {
  "cache-control": "private, no-store",
  "cdn-cache-control": "no-store",
  "vercel-cdn-cache-control": "no-store",
  "content-type": "application/json",
  "x-content-type-options": "nosniff",
};
export async function exportSearchHour(
  request: Request,
  kind: HourKind,
  roles: SourceRoles,
  connect: (
    token: string,
  ) => Promise<{ store: ProjectStore; readers: ProjectReaders }>,
  clock: () => number = Date.now,
) {
  const firstToken = fixedToken(request, roles.first);
  const token = firstToken ?? fixedToken(request, roles.next);
  if (!token) return new Response(null, { status: 404, headers });
  const url = new URL(request.url);
  if (
    url.search ||
    request.method !== "POST" ||
    request.headers.get("content-type")?.split(";")[0] !== "application/json"
  )
    return new Response(null, { status: 400, headers });
  let index: number, windowStart: SearchWindowStart;
  try {
    const input = hourRequest.parse(
      JSON.parse(await boundedText(request.body, 64)),
    );
    index = input.index;
    windowStart = input.windowStart ?? FIRST_SEARCH_WINDOW;
    if (windowStart !== (firstToken ? FIRST_SEARCH_WINDOW : NEXT_SEARCH_WINDOW))
      return new Response(null, { status: 404, headers });
  } catch (error) {
    return new Response(null, {
      status: error instanceof HourUnavailable ? error.status : 400,
      headers,
    });
  }
  const now = clock();
  const eligible =
    kind === "ssr"
      ? windowEnd(windowStart)
      : buyerBounds(index, windowStart).eligible;
  const expiry = windowExpiry(windowStart);
  if (now >= expiry || now < eligible)
    return new Response(null, {
      status: now >= expiry ? 410 : 425,
      headers,
    });
  try {
    const { store, readers } = await connect(token),
      slot = { kind, index, windowStart };
    if (!(await store.admit(slot)))
      throw new HourUnavailable(429, "hour-access-exhausted");
    const body = await captureSearchHour(
      slot,
      (name, read) => store.stage(slot, name, read),
      readers,
    );
    if (Buffer.byteLength(body) > (kind === "ssr" ? 540672 : 3 * 1024 * 1024))
      throw new HourUnavailable(413, "hour-too-large");
    if (readers.now() >= expiry)
      throw new HourUnavailable(410, "window-expired");
    return new Response(body, { headers });
  } catch (error) {
    const known = error instanceof HourUnavailable;
    const status = known ? error.status : 503;
    return new Response(
      JSON.stringify({
        reason: known ? error.reason : "source-unavailable",
        index,
      }),
      {
        status,
        headers: status === 409 ? { ...headers, "retry-after": "15" } : headers,
      },
    );
  }
}
