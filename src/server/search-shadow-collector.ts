import { ShadowSubmission, SHADOW_BYTES } from "~/lib/search-shadow-batch";
import {
  shadowStart,
  type ShadowSchedule,
  SHADOW_DURATION,
  SHADOW_RETENTION,
} from "~/lib/search-shadow-window";

export const SHADOW_BUCKET_LIMIT = 64;
export const SHADOW_APPEND = `
local n = redis.call('LLEN', KEYS[1])
local stored = 0
if ARGV[2] == 'batch' and n < tonumber(ARGV[3]) then
  redis.call('RPUSH', KEYS[1], ARGV[1])
  redis.call('PEXPIREAT', KEYS[1], ARGV[4])
  stored = 1
end
local kind = ARGV[2]
if kind == 'batch' and stored == 0 then kind = 'capacity' end
redis.call('HINCRBY', KEYS[2], kind, 1)
redis.call('PEXPIREAT', KEYS[2], ARGV[4])
return stored
`;

type Rejection = "invalid" | "oversized" | "clock";
export type RecordObservation = (input: {
  bucket: string;
  expiry: number;
  entry: { kind: "batch"; value: string } | { kind: Rejection };
}) => Promise<boolean>;

async function readBody(request: Request) {
  if (Number(request.headers.get("content-length") ?? 0) > SHADOW_BYTES)
    return { kind: "oversized" } as const;
  const reader = request.body?.getReader();
  if (!reader) return { kind: "invalid" } as const;
  const bytes = new Uint8Array(SHADOW_BYTES);
  let used = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (used + part.value.length > SHADOW_BYTES) {
        await reader.cancel();
        return { kind: "oversized" } as const;
      }
      bytes.set(part.value, used);
      used += part.value.length;
    }
    const json: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)),
    );
    const batch = ShadowSubmission.safeParse(json);
    return batch.success
      ? ({ kind: "batch", batch: batch.data } as const)
      : ({ kind: "invalid" } as const);
  } catch {
    return { kind: "invalid" } as const;
  } finally {
    reader.releaseLock();
  }
}

const answer = (status: number) =>
  new Response(null, { status, headers: { "cache-control": "no-store" } });
export async function collectObservation(
  request: Request,
  options: {
    start: ShadowSchedule;
    now: () => number;
    origin: string;
    record: RecordObservation;
  },
) {
  const receivedAt = options.now(),
    start = shadowStart(options.start, receivedAt);
  if (start === null) return answer(404);
  if (
    request.method !== "POST" ||
    request.headers.get("origin") !== options.origin ||
    new URL(request.url).search ||
    request.headers.get("content-type")?.split(";")[0] !== "application/json"
  )
    return answer(403);
  const input = await readBody(request);
  const bucket =
    "junkyard-index:rewrite:buyer-shadow:v1:{" +
    start +
    ":" +
    Math.floor((receivedAt - start) / 3_600_000) +
    "}";
  const expiry = start + SHADOW_DURATION + SHADOW_RETENTION;
  try {
    if (input.kind !== "batch") {
      await options.record({ bucket, expiry, entry: { kind: input.kind } });
      return answer(input.kind === "oversized" ? 413 : 422);
    }
    if (
      input.batch.sentAt < start ||
      input.batch.sentAt >= start + SHADOW_DURATION ||
      Math.abs(input.batch.sentAt - receivedAt) > 600_000
    ) {
      await options.record({ bucket, expiry, entry: { kind: "clock" } });
      return answer(422);
    }
    // This packet is an untrusted browser observation. Only server receipt
    // time and the fact that the request reached this endpoint are authoritative.
    const stored = await options.record({
      bucket,
      expiry,
      entry: {
        kind: "batch",
        value: JSON.stringify({
          provenance: "browser-reported",
          receivedAt,
          submission: input.batch,
        }),
      },
    });
    return answer(stored ? 202 : 429);
  } catch {
    return answer(503);
  }
}
