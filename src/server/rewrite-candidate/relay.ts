import type { SearchWindowStart } from "~/lib/search-observation-period";
import { receiptWindow } from "../rewrite-receipts/window";
import { authorized, boundedBody } from "../rewrite-receipts/http";
import { compactJson } from "../rewrite-receipts/logs";
import {
  acceptsWrite,
  DIGEST,
  filename,
  WINDOW_START,
} from "../rewrite-receipts/receipt";
import {
  createReceipt,
  readReceipt,
  type ReceiptStorage,
  sha256,
} from "../rewrite-receipts/storage";
import { slotPath, type SlotLedger } from "./ledger";
import { CandidateCommand, replayRequest } from "./request";
import { envelope, REPLY_BYTES, replySchema, type Stage } from "./stage";
import {
  confirmSupplement,
  parseSupplement,
  SUPPLEMENT_BYTES,
  supplementPath,
} from "./supplement";

export const candidatePrefix = (start: SearchWindowStart) =>
  "https://junkyardindex.com/api/internal/rewrite/candidate/v1/" + start + "/";
export const PREFIX = candidatePrefix(WINDOW_START);
export type Relay = {
  verifier?: string;
  now: () => number;
  stage: () => Stage;
  storage: () => ReceiptStorage;
  ledger: () => SlotLedger;
};
const answer = (status: number, bytes?: Uint8Array<ArrayBuffer> | string) =>
  new Response(bytes, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "content-type": "application/json",
      "x-content-type-options": "nosniff",
    },
  });

async function replay(c: CandidateCommand, deps: Relay, signal: AbortSignal) {
  const { writeEnd } = receiptWindow(c.windowStart);
  const storage = deps.storage(),
    ledger = deps.ledger(),
    stage = deps.stage();
  const receipt = { kind: "buyer", index: c.index } as const;
  const bytes = await readReceipt(storage, filename(receipt));
  if (!bytes) return answer(404);
  const req = replayRequest(bytes, c, deps.now(), stage.newestReplay);
  if (!req) return answer(409);
  const claim = sha256(JSON.stringify([c, stage.version]));
  if (!acceptsWrite(receipt, deps.now(), c.windowStart)) return answer(409);
  const state = await ledger.reserve(
    c.index,
    c.slot,
    claim,
    req.predicateSha256,
  );
  if (state === "refused") return answer(409);
  const key = slotPath(c.index, c.slot);
  let saved = await storage.read(key);
  if (!saved && state === "fresh") {
    const startedAt = deps.now();
    if (!acceptsWrite(receipt, startedAt, c.windowStart)) return answer(409);
    const result = await stage.search(
      req,
      AbortSignal.any([signal, AbortSignal.timeout(4000)]),
    );
    const finishedAt = deps.now();
    if (finishedAt < startedAt || finishedAt >= writeEnd) return answer(409);
    const reply = Buffer.from(
      JSON.stringify(envelope(c, stage.version, startedAt, finishedAt, result)),
    );
    if (reply.byteLength > REPLY_BYTES)
      throw Error("Candidate receipt exceeded its storage bound.");
    try {
      await storage.create(key, reply);
    } catch (error) {
      saved = await storage.read(key);
      if (!saved) throw error;
    }
    saved ??= await storage.read(key);
    if (!saved || sha256(saved) !== sha256(reply))
      throw Error("Candidate receipt readback failed.");
  }
  if (!saved) {
    if (state === "pending") return answer(409);
    throw Error("Candidate ledger has no matching immutable receipt.");
  }
  if (saved.byteLength > REPLY_BYTES)
    throw Error("Stored candidate receipt exceeds its size bound.");
  const hash = sha256(saved);
  if (DIGEST.test(state) && state !== hash)
    throw Error("Candidate receipt digest differs from its slot.");
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(saved);
  const parsed = replySchema.safeParse(compactJson(text));
  if (!parsed.success) throw Error("Invalid stored candidate receipt.");
  const r = parsed.data;
  if (
    r.windowStart !== c.windowStart ||
    r.index !== c.index ||
    r.slot !== c.slot ||
    r.buyerSha256 !== c.buyerSha256 ||
    r.challenge !== c.challenge ||
    r.requestSha256 !== c.requestSha256 ||
    r.workerVersion !== stage.version ||
    !acceptsWrite(receipt, r.startedAt, c.windowStart) ||
    r.finishedAt < r.startedAt ||
    r.finishedAt >= writeEnd ||
    r.finishedAt > deps.now() ||
    r.result.hits.length > Math.min(req.spec.hitsPerPage, r.result.nbHits) ||
    JSON.stringify(r) !== text
  )
    throw Error("Stored candidate receipt conflicts with its claim.");
  if (!(await ledger.finish(c.index, c.slot, claim, hash)))
    throw Error("Candidate slot finalization failed.");
  return answer(200, saved);
}

const admission = CandidateCommand.pick({
  version: true,
  windowStart: true,
  index: true,
  buyerSha256: true,
});
const jsonRequest = (request: Request) =>
  request.headers.get("content-type") === "application/json" &&
  (request.headers.get("content-encoding") ?? "identity") === "identity";
const utf8 = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

async function admit(request: Request, deps: Relay, start: SearchWindowStart) {
  if (request.method !== "POST") return answer(405);
  if (!jsonRequest(request)) return answer(415);
  const bytes = await boundedBody(request, 192);
  if (!bytes) return answer(413);
  const record = admission.safeParse(compactJson(utf8(bytes)));
  if (!record.success || record.data.windowStart !== start) return answer(400);
  const { index, buyerSha256 } = record.data;
  const receipt = { kind: "buyer", index } as const;
  if (!acceptsWrite(receipt, deps.now(), start)) return answer(409);
  const buyer = await readReceipt(deps.storage(), filename(receipt));
  if (!buyer || sha256(buyer) !== buyerSha256) return answer(409);
  // Only the first positively acknowledged claim may authorize expensive SQL.
  try {
    const granted = await deps.ledger().admit(index, buyerSha256);
    return answer(
      granted && acceptsWrite(receipt, deps.now(), start) ? 201 : 409,
    );
  } catch {
    return answer(409);
  }
}

async function supplement(
  request: Request,
  deps: Relay,
  index: number,
  start: SearchWindowStart,
) {
  const key = supplementPath(index);
  const { writeEnd } = receiptWindow(start);
  if (request.method === "GET") {
    const bytes = await readReceipt(deps.storage(), key);
    if (deps.now() >= writeEnd) return answer(410);
    return bytes === null ? answer(404) : answer(200, bytes);
  }
  if (request.method !== "PUT") return answer(405);
  if (request.headers.get("if-none-match") !== "*") return answer(428);
  if (!jsonRequest(request)) return answer(415);
  const bytes = await boundedBody(request, SUPPLEMENT_BYTES);
  if (!bytes) return answer(413);
  const receipt = { kind: "buyer", index } as const;
  const witness = parseSupplement(utf8(bytes), index, start);
  if (!witness) return answer(400);
  const storage = deps.storage(),
    ledger = deps.ledger();
  const buyer = await readReceipt(storage, filename(receipt));
  if (!buyer) return answer(409);
  const slots = await ledger.digests(index);
  const admitted = await ledger.admitted(index, sha256(buyer));
  if (
    !confirmSupplement(
      witness,
      buyer,
      slots,
      deps.stage().version,
      deps.now(),
      admitted,
    )
  )
    return answer(400);
  if (!acceptsWrite(receipt, deps.now(), start)) return answer(410);
  return answer(await createReceipt(storage, key, bytes));
}

export async function serveCandidate(
  request: Request,
  deps: Relay,
  start: SearchWindowStart = WINDOW_START,
): Promise<Response> {
  const prefix = candidatePrefix(start);
  const { writeEnd } = receiptWindow(start);
  if (!request.url.startsWith(prefix)) return answer(404);
  if (!authorized(request, deps.verifier)) return answer(401);
  if (deps.now() >= writeEnd) return answer(410);
  const path = request.url.slice(prefix.length);
  try {
    if (path === "admit") return await admit(request, deps, start);
    const fixed = /^(buyer|slots|candidate)\/([0-3][0-9]|4[0-7])\.json$/.exec(
      path,
    );
    if (fixed) {
      const index = Number(fixed[2]),
        receipt = { kind: "buyer", index } as const;
      if (!acceptsWrite(receipt, deps.now(), start)) return answer(409);
      if (fixed[1] === "candidate")
        return await supplement(request, deps, index, start);
      if (request.method !== "GET") return answer(405);
      const body =
        fixed[1] === "buyer"
          ? await readReceipt(deps.storage(), filename(receipt))
          : JSON.stringify(await deps.ledger().digests(index));
      if (deps.now() >= writeEnd) return answer(410);
      return body === null ? answer(404) : answer(200, body);
    }
    if (path !== "replay") return answer(404);
    if (request.method !== "POST") return answer(405);
    if (
      request.headers.get("content-type") !== "application/json" ||
      (request.headers.get("content-encoding") ?? "identity") !== "identity"
    )
      return answer(415);
    const body = await boundedBody(request, 512);
    if (!body) return answer(413);
    const c = CandidateCommand.safeParse(
      compactJson(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body),
      ),
    );
    if (!c.success || c.data.windowStart !== start) return answer(400);
    if (
      !acceptsWrite({ kind: "buyer", index: c.data.index }, deps.now(), start)
    )
      return answer(409);
    const result = await replay(c.data, deps, request.signal);
    return deps.now() >= writeEnd ? answer(410) : result;
  } catch {
    return answer(503);
  }
}
