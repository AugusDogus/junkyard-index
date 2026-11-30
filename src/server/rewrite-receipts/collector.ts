import { timingSafeEqual } from "node:crypto";
import {
  acceptsWrite,
  WRITE_END,
  byteLimit,
  DIGEST,
  filename,
  receiptAt,
  validateReceipt,
} from "./receipt";
import {
  createReceipt,
  readReceipt,
  sha256,
  verifiesHours,
  type ReceiptStorage,
} from "./storage";

type Dependencies = {
  verifier?: string;
  now: () => number;
  storage: () => ReceiptStorage;
};
const response = (status: number, bytes?: Uint8Array<ArrayBuffer>) =>
  new Response(bytes, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "content-type": "application/json",
      "x-content-type-options": "nosniff",
    },
  });

function authorized(request: Request, verifier?: string) {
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

async function boundedBody(request: Request, limit: number) {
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

export async function collectReceipt(
  request: Request,
  deps: Dependencies,
): Promise<Response> {
  if (!authorized(request, deps.verifier)) return response(401);
  const url = new URL(request.url);
  const receipt = !url.search && receiptAt(url.pathname);
  if (!receipt) return response(404);
  if (request.method !== "GET" && request.method !== "PUT")
    return response(405);
  if (deps.now() >= WRITE_END) return response(410);
  const key = filename(receipt);
  try {
    if (request.method === "GET") {
      const stored = await readReceipt(deps.storage(), key);
      if (deps.now() >= WRITE_END) return response(410);
      return stored === null ? response(404) : response(200, stored);
    }
    if (!acceptsWrite(receipt, deps.now())) return response(409);
    if (request.headers.get("if-none-match") !== "*") return response(428);
    if (
      request.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "application/json" ||
      (request.headers.has("content-encoding") &&
        request.headers.get("content-encoding") !== "identity")
    )
      return response(415);
    const bytes = await boundedBody(request, byteLimit(receipt));
    if (!bytes) return response(413);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      );
    } catch {
      return response(400);
    }
    const now = deps.now();
    if (!acceptsWrite(receipt, now)) return response(409);
    const parsed = validateReceipt(receipt, text, now);
    if (!parsed) return response(400);
    const storage = deps.storage();
    if (
      receipt.kind === "final" &&
      parsed.kind === "final" &&
      !(await verifiesHours(storage, receipt.series, parsed.digests))
    )
      return response(409);
    return response(await createReceipt(storage, key, bytes));
  } catch {
    return response(503);
  }
}
