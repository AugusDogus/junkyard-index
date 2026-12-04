import {
  FIRST_SEARCH_WINDOW,
  DEC05_SEARCH_WINDOW,
  NEXT_SEARCH_WINDOW,
  type SearchWindowStart,
} from "~/lib/search-observation-period";
import { boundedText, HourUnavailable } from "./search-hour-transfer";
import { searchWindowVerifier } from "./search-window-verifier";
import { fixedToken } from "./rewrite-observation-auth";
import { z } from "zod/v4";
import { windowExpiry, windowEnd, buyerBounds } from "./search-hour-log";
import { type HourKind, type ProjectStore } from "./search-hour-store";
import { captureSearchHour, type ProjectReaders } from "./search-hour-capture";

const hourRequest = z.strictObject({
  index: z.number().int().min(0).max(47),
  windowStart: z.literal([NEXT_SEARCH_WINDOW, DEC05_SEARCH_WINDOW]).optional(),
});

type SourceRoles = { first?: string; next?: string; dec05?: string };
export function sourceHourRoles(
  kind: HourKind,
  config: NodeJS.ProcessEnv = process.env,
): SourceRoles {
  if (config.VERCEL_ENV !== "production") return {};
  return {
    first: searchWindowVerifier(FIRST_SEARCH_WINDOW, kind, config),
    next: searchWindowVerifier(NEXT_SEARCH_WINDOW, kind, config),
    dec05: searchWindowVerifier(DEC05_SEARCH_WINDOW, kind, config),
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
  const grant = [
    [FIRST_SEARCH_WINDOW, roles.first],
    [NEXT_SEARCH_WINDOW, roles.next],
    [DEC05_SEARCH_WINDOW, roles.dec05],
  ] as const;
  const authorized = grant.flatMap(([start, verifier]) => {
    const token = fixedToken(request, verifier);
    return token ? [{ start, token }] : [];
  })[0];
  if (!authorized) return new Response(null, { status: 404, headers });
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
    if (windowStart !== authorized.start)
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
    const { store, readers } = await connect(authorized.token),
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
