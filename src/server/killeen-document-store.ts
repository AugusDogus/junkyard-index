import { gunzipSync, gzipSync } from "node:zlib";
import { Redis } from "@upstash/redis";
import { z } from "zod";
import { env } from "~/env";
import type { KilleenDocument } from "~/lib/killeen-slice";
import {
  killeenSha256,
  nativeDocumentProof,
  parseNativeDocumentProof,
} from "./killeen-document-proof";
import { approvedKilleenDocument } from "./killeen-document-body";

const transport =
  "https://junkyard-index-rewrite-marketiyjk5vy26bvktdysnj7xiotj5.augusdogus.workers.dev/_internal/killeen-document";
const maxDocumentBytes = 384 * 1024;
const maxPairJsonBytes = 2 * maxDocumentBytes + 8 * 1024;
const maxAgeMs = 15 * 60_000;
const maxDownloadMs = 5_000;

const document = z.object({
  html: z.string().min(1).max(maxDocumentBytes),
  proof: nativeDocumentProof,
});
const pair = z.object({
  first: document,
  second: document,
  incumbentNearbySha256: z.string().regex(/^[a-f0-9]{64}$/),
});
type KilleenDocumentPair = z.infer<typeof pair>;

const storedPair = z.object({
  sourcePublishedAt: z.number().int(),
  renderedAt: z.number().int(),
  gzip: z
    .string()
    .min(1)
    .max(maxPairJsonBytes * 2),
});

export function killeenDocumentGrant(now: number) {
  const bearer = env.KILLEEN_MARKETING_BEARER;
  const expiresAt = env.KILLEEN_MARKETING_GRANT_EXPIRES_AT;
  if (!bearer || !expiresAt || expiresAt <= now) return null;
  return {
    bearer,
    expiresAt,
    key: "killeen:documents:v1:" + killeenSha256(bearer),
  };
}

type Grant = NonNullable<ReturnType<typeof killeenDocumentGrant>>;

function redis(signal: AbortSignal) {
  return new Redis({
    url: env.UPSTASH_REDIS_REST_URL,
    token: env.UPSTASH_REDIS_REST_TOKEN,
    retry: { retries: 0 },
    enableAutoPipelining: false,
    signal,
  });
}

export async function storedKilleenDocuments(
  grant: Grant,
  signal: AbortSignal,
) {
  const stored = storedPair.safeParse(
    await redis(signal).get<unknown>(grant.key),
  );
  if (!stored.success) return null;
  try {
    const json = gunzipSync(Buffer.from(stored.data.gzip, "base64"), {
      maxOutputLength: maxPairJsonBytes,
    });
    const decoded = pair.safeParse(JSON.parse(json.toString("utf8")));
    return decoded.success ? decoded.data : null;
  } catch {
    return null;
  }
}

export function killeenPairExpiresAt(
  documents: KilleenDocumentPair,
  grant: Grant,
) {
  return Math.min(
    documents.first.proof.validUntil,
    documents.second.proof.validUntil,
    documents.first.proof.renderedAt + maxAgeMs,
    documents.second.proof.renderedAt + maxAgeMs,
    grant.expiresAt,
  );
}

// A delayed refresh cannot replace a later wire generation or expiration.
const retainNewest = `
local current = redis.call('GET', KEYS[1])
if current then
  local parsed = cjson.decode(current)
  if parsed.sourcePublishedAt > tonumber(ARGV[1]) or parsed.renderedAt > tonumber(ARGV[2]) then
    return 0
  end
end
redis.call('SET', KEYS[1], ARGV[3], 'PXAT', ARGV[4])
return 1
`;

export async function retainKilleenDocuments(
  grant: Grant,
  documents: KilleenDocumentPair,
) {
  const expiresAt = killeenPairExpiresAt(documents, grant);
  if (expiresAt <= Date.now()) return false;
  const { sourcePublishedAt, renderedAt } = documents.first.proof;
  const json = JSON.stringify(documents);
  if (Buffer.byteLength(json) > maxPairJsonBytes) return false;
  const stored = {
    sourcePublishedAt,
    renderedAt,
    gzip: gzipSync(json).toString("base64"),
  };
  return (
    (await redis(AbortSignal.timeout(maxDownloadMs)).eval(
      retainNewest,
      [grant.key],
      [sourcePublishedAt, renderedAt, JSON.stringify(stored), expiresAt],
    )) === 1
  );
}

async function boundedBody(response: Response) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let html = "";
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return html + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > maxDocumentBytes) return null;
      html += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export async function fetchKilleenDocument(
  page: KilleenDocument["page"],
  grant: Grant,
) {
  const response = await fetch(
    transport + (page === "second" ? "/page/2" : ""),
    {
      headers: { accept: "text/html", authorization: `Bearer ${grant.bearer}` },
      redirect: "error",
      signal: AbortSignal.timeout(maxDownloadMs),
      cache: "no-store",
    },
  );
  const proof = parseNativeDocumentProof(
    response.headers.get("x-junkyard-yard-publication"),
  );
  if (
    response.status !== 200 ||
    !proof ||
    response.headers.get("cache-control") !== "private, no-store" ||
    response.headers.get("x-robots-tag") !== "noindex, nofollow" ||
    !response.headers.get("content-type")?.startsWith("text/html;") ||
    response.headers.has("set-cookie")
  ) {
    await response.body?.cancel();
    return null;
  }
  const html = await boundedBody(response);
  return html && approvedKilleenDocument(html, proof) ? { html, proof } : null;
}
