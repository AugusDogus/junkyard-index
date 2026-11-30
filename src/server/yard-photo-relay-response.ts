import { YardPhotoRelay } from "~/lib/yard-photo-relay";

// A full-size CDN photo is 30 to 130 KB; anything near this is not a photo.
const MAX_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

type FetchPhoto = (url: URL, init: RequestInit) => Promise<Response>;
type CdnPhoto = ArrayBuffer | "missing";

// A photo the CDN does not have may appear later, so the miss expires soon.
const missing = () =>
  new Response(null, {
    status: 404,
    headers: { "Cache-Control": "public, max-age=3600" },
  });

/** The CDN's JPEG bytes, "missing", or the fetch failure. */
async function readPhoto(url: URL, fetchPhoto: FetchPhoto): Promise<CdnPhoto> {
  const answer = await fetchPhoto(url, {
    headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "image/*" },
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const type = answer.headers.get("content-type") ?? "";
  // S3 behind the CDN answers 403 for a photo that is not there. Only JPEGs
  // pass: the bucket is a vendor's, and an SVG would run script on our origin.
  if (
    !answer.ok ||
    type.split(";")[0]?.trim().toLowerCase() !== "image/jpeg" ||
    Number(answer.headers.get("content-length")) > MAX_BYTES
  ) {
    await answer.body?.cancel();
    return "missing";
  }
  const bytes = await answer.arrayBuffer();
  return bytes.byteLength > MAX_BYTES ? "missing" : bytes;
}

/**
 * One shared-CDN photo for wsrv to resize (see YardPhotoRelay). wsrv and
 * Vercel's CDN cache the answer, so each photo is fetched about once.
 */
export async function yardPhotoRelayResponse(
  segments: readonly string[],
  fetchPhoto: FetchPhoto = fetch,
): Promise<Response> {
  const upstream = YardPhotoRelay.upstreamUrl(segments);
  if (!upstream) return missing();
  let photo: CdnPhoto;
  try {
    photo = await readPhoto(upstream, fetchPhoto);
  } catch (cause) {
    console.error(
      "Yard photo relay could not read the CDN; pages fall back to the full-size photo. Retry later or check the CDN.",
      { url: upstream.href, cause },
    );
    return new Response(null, {
      status: 502,
      headers: { "Cache-Control": "no-store" },
    });
  }
  if (photo === "missing") return missing();
  return new Response(photo, {
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(photo.byteLength),
      "Cache-Control": "public, max-age=86400, s-maxage=2592000",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
