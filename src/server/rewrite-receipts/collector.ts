import {
  FIRST_SEARCH_WINDOW,
  type SearchWindowStart,
} from "~/lib/search-observation-period";
import { receiptWindow } from "./window";
import { authorized, boundedBody } from "./http";
import {
  acceptsWrite,
  byteLimit,
  filename,
  receiptAt,
  validateReceipt,
} from "./receipt";
import {
  createReceipt,
  readReceipt,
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

export async function collectReceipt(
  request: Request,
  deps: Dependencies,
  start: SearchWindowStart = FIRST_SEARCH_WINDOW,
): Promise<Response> {
  if (!authorized(request, deps.verifier)) return response(401);
  const url = new URL(request.url);
  const receipt = !url.search && receiptAt(url.pathname, start);
  if (!receipt) return response(404);
  if (request.method !== "GET" && request.method !== "PUT")
    return response(405);
  const { writeEnd } = receiptWindow(start);
  if (deps.now() >= writeEnd) return response(410);
  const key = filename(receipt);
  try {
    if (request.method === "GET") {
      const stored = await readReceipt(deps.storage(), key);
      if (deps.now() >= writeEnd) return response(410);
      return stored === null ? response(404) : response(200, stored);
    }
    if (!acceptsWrite(receipt, deps.now(), start)) return response(409);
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
    if (!acceptsWrite(receipt, now, start)) return response(409);
    const parsed = validateReceipt(receipt, text, now, start);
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
