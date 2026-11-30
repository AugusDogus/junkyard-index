import { boundedText, HourUnavailable } from "./search-hour-transfer";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod/v4";
import { BUYER_EXPIRY, BUYER_WINDOW_END, buyerBounds } from "./search-hour-log";
import { type HourKind, type ProjectStore } from "./search-hour-store";
import { captureSearchHour, type ProjectReaders } from "./search-hour-capture";

function fixedToken(request: Request, digest: string | undefined) {
  if (!digest || !/^[0-9a-f]{64}$/.test(digest)) return null;
  const match = /^Bearer ([a-f0-9]{64})$/.exec(
    request.headers.get("authorization") ?? "",
  );
  const token = match?.[1];
  if (
    !token ||
    !timingSafeEqual(
      createHash("sha256").update(token).digest(),
      Buffer.from(digest, "hex"),
    )
  )
    return null;
  return token;
}
const hourRequest = z.strictObject({ index: z.number().int().min(0).max(47) });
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
  digest: string | undefined,
  connect: (
    token: string,
  ) => Promise<{ store: ProjectStore; readers: ProjectReaders }>,
  clock: () => number = Date.now,
) {
  const token = fixedToken(request, digest);
  if (!token) return new Response(null, { status: 404, headers });
  const url = new URL(request.url);
  if (
    url.search ||
    request.method !== "POST" ||
    request.headers.get("content-type")?.split(";")[0] !== "application/json"
  )
    return new Response(null, { status: 400, headers });
  let index: number;
  try {
    index = hourRequest.parse(
      JSON.parse(await boundedText(request.body, 64)),
    ).index;
  } catch (error) {
    return new Response(null, {
      status: error instanceof HourUnavailable ? error.status : 400,
      headers,
    });
  }
  const now = clock();
  const eligible =
    kind === "ssr" ? BUYER_WINDOW_END : buyerBounds(index).eligible;
  if (now >= BUYER_EXPIRY || now < eligible)
    return new Response(null, {
      status: now >= BUYER_EXPIRY ? 410 : 425,
      headers,
    });
  try {
    const { store, readers } = await connect(token),
      slot = { kind, index };
    if (!(await store.admit(slot)))
      throw new HourUnavailable(429, "hour-access-exhausted");
    const body = await captureSearchHour(
      kind,
      index,
      (name, read) => store.stage(slot, name, read),
      readers,
    );
    if (Buffer.byteLength(body) > (kind === "ssr" ? 540672 : 3 * 1024 * 1024))
      throw new HourUnavailable(413, "hour-too-large");
    if (readers.now() >= BUYER_EXPIRY)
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
