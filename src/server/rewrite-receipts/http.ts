import { timingSafeEqual } from "node:crypto";
import { DIGEST } from "./receipt";
import { sha256 } from "./storage";

export function authorized(request: Request, verifier?: string) {
  if (!verifier || !DIGEST.test(verifier)) return false;
  const token = /^Bearer ([a-f0-9]{64})$/.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  return (
    !!token &&
    timingSafeEqual(
      Buffer.from(sha256(token), "hex"),
      Buffer.from(verifier, "hex"),
    )
  );
}

export async function boundedBody(request: Request | Response, limit: number) {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit))
    return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}
