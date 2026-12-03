import { createHash } from "node:crypto";
import { getSessionCookie } from "better-auth/cookies";
import { PLAN_TIERS, PLANS } from "~/lib/plans";
import release from "./guest-pricing-release.json";

const documentPath = "/pricing";
const viewerPath = "/api/dashboard/viewer";
const readBudgetMs = 350;
const noStore = {
  "cache-control": "private, no-store",
  "vercel-cdn-cache-control": "no-store",
};

type ReleasedAsset = { sha256: string; bytes: number; type: string };
type ReadAsset = (url: URL, options: RequestInit) => Promise<Response>;

const assets: Readonly<Record<string, ReleasedAsset | undefined>> =
  release.assets;

const matchesPlans = PLAN_TIERS.every((tier) => {
  const { name, monthlyPrice, annualPrice } = PLANS[tier];
  const approved = release.plans[tier];
  return (
    name === approved.name &&
    monthlyPrice === approved.monthlyPrice &&
    annualPrice === approved.annualPrice
  );
});

function isAnonymous(request: Request): boolean {
  return !request.headers.has("authorization") && !getSessionCookie(request);
}

function pricingAnalytics() {
  const token = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  const host = process.env.NEXT_PUBLIC_POSTHOG_HOST;
  if (!token || !/^phc_[A-Za-z0-9]{20,100}$/u.test(token)) return undefined;
  if (
    host !== "https://us.i.posthog.com" &&
    host !== "https://eu.i.posthog.com"
  )
    return undefined;

  return { token, host };
}

function isPricingViewer(request: Request): boolean {
  if (
    request.method !== "GET" ||
    !isAnonymous(request) ||
    request.headers.get("sec-fetch-site") !== "same-origin"
  )
    return false;

  const referer = URL.parse(request.headers.get("referer") ?? "");
  return referer?.pathname === documentPath && !referer.search;
}

async function readReleasedBytes(
  path: string,
  file: ReleasedAsset,
  token: string,
  read: ReadAsset,
): Promise<ArrayBuffer | null> {
  try {
    const response = await read(new URL(path, release.origin), {
      headers: {
        authorization: `Bearer ${token}`,
        accept: file.type,
        "user-agent": "Junkyard Index pricing relay",
      },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(readBudgetMs),
    });

    const type = response.headers.get("content-type")?.split(";")[0];
    if (
      response.status !== 200 ||
      response.headers.has("set-cookie") ||
      type !== file.type ||
      !response.body
    ) {
      await response.body?.cancel();
      return null;
    }

    const body = new Uint8Array(file.bytes);
    const stream = response.body.getReader();
    let offset = 0;

    for (;;) {
      const chunk = await stream.read();
      if (chunk.done) break;
      if (offset + chunk.value.byteLength > body.byteLength) {
        await stream.cancel();
        return null;
      }
      body.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }

    return offset === body.byteLength &&
      createHash("sha256").update(body).digest("hex") === file.sha256
      ? body.buffer
      : null;
  } catch {
    return null;
  }
}

export async function serveGuestPricing(
  request: Request,
  token = process.env.JUNKYARD_PRICING_READ_TOKEN,
  read: ReadAsset = fetch,
): Promise<Response | null> {
  if (!matchesPlans || !token || !/^[0-9a-f]{64}$/u.test(token)) return null;

  const url = new URL(request.url);
  const path = url.pathname;
  if (url.search) return null;
  if (path === viewerPath)
    return isPricingViewer(request)
      ? Response.json(
          { kind: "guest", analytics: pricingAnalytics() },
          { headers: noStore },
        )
      : null;

  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const document = path === documentPath;
  const accept = request.headers.get("accept");
  if (
    document &&
    (!isAnonymous(request) ||
      (accept && !accept.includes("text/html") && !accept.includes("*/*")))
  )
    return null;

  const file = document ? release.document : assets[path];
  if (!file) return null;
  const bytes = await readReleasedBytes(path, file, token, read);
  if (!bytes) return null;

  return new Response(request.method === "HEAD" ? null : bytes, {
    headers: {
      ...(document
        ? noStore
        : { "cache-control": "public, max-age=31536000, immutable" }),
      "content-type": document ? "text/html; charset=utf-8" : file.type,
      "content-length": String(bytes.byteLength),
      "x-content-type-options": "nosniff",
    },
  });
}
