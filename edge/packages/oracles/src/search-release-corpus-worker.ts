import { BuyerAccess, SearchSpec } from "@junkyard-index/search";
import { Schema } from "effect";
import {
  CandidateReply,
  encodeCandidateReply,
  requestDigest,
  WorkerPage,
} from "./candidate-slot.ts";
import { EXPIRES, HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { readPrivateCorpusPage } from "./private-corpus-page.ts";
import { pinned } from "./search-release-corpus-data.ts";

export const Fingerprint = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
export const PinnedFile = Schema.Struct({ bytes: Schema.String, sha256: Fingerprint });

export const EffectiveRequest = Schema.Struct({
  spec: SearchSpec,
  hidden: BuyerAccess.fields.hiddenSources.check(
    Schema.makeFilter((s) => s.every((x, i) => x > (s[i - 1] ?? ""))),
  ),
});

const deployment = CandidateReply.fields.workerVersion;
const instant = Schema.Natural;

const rawHttp = Schema.Struct({
  url: Schema.String,
  method: Schema.Literal("POST"),
  requestBody: Schema.String,
  responseBody: Schema.String,
  status: Schema.Literal(200),
  cfRay: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}-[A-Z]{3}$/u)),
  startedAt: instant,
  finishedAt: instant,
});

// A private HTTP transcript may retain only the CF-Ray response header. The
// corresponding Cloudflare invocation supplies the deployed script version.
const invocation = Schema.Struct({
  timestamp: Schema.Union([Schema.String, Schema.Natural]),
  $workers: Schema.Struct({
    requestId: Schema.String,
    scriptName: Schema.String,
    scriptVersion: Schema.Struct({ id: deployment }),
    outcome: Schema.Literal("ok"),
    eventType: Schema.Literal("fetch"),
    event: Schema.Struct({
      request: Schema.Struct({ url: Schema.String, method: Schema.Literal("POST") }),
      response: Schema.Struct({ status: Schema.Literal(200) }),
    }),
  }),
});

// Workers Logs and live Tail expose the same fetch invocation in different envelopes.
const liveTail = Schema.Struct({
  eventTimestamp: instant,
  scriptName: Schema.String,
  scriptVersion: Schema.Struct({ id: deployment }),
  truncated: Schema.Literal(false),
  outcome: Schema.Literal("ok"),
  event: Schema.Struct({
    request: Schema.Struct({
      url: Schema.String,
      method: Schema.Literal("POST"),
      headers: Schema.Struct({
        "cf-ray": Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/u)),
      }),
    }),
    response: Schema.Struct({ status: Schema.Literal(200) }),
  }),
});

function readInvocation(bytes: string) {
  const record = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Union([invocation, liveTail])),
  )(bytes);

  if ("$workers" in record) return record;

  return {
    timestamp: record.eventTimestamp,
    $workers: {
      requestId: record.event.request.headers["cf-ray"],
      scriptName: record.scriptName,
      scriptVersion: record.scriptVersion,
      event: record.event,
    },
  };
}

export const CorpusWorker = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("slot"), reply: PinnedFile }),
  Schema.Struct({ kind: Schema.Literal("http"), transcript: PinnedFile, invocation: PinnedFile }),
]);

const rawPage = Schema.Struct({ nbHits: WorkerPage.fields.nbHits, hits: WorkerPage.fields.hits });
const strict = { onExcessProperty: "error" } as const;
const buyerQuery = Schema.Struct({ access: BuyerAccess, spec: SearchSpec });

function httpRequest(raw: typeof rawHttp.Type) {
  const url = new URL(raw.url);

  const matched =
    /^https:\/\/(junkyard-index-rewrite-api-parallel-[a-z0-9]+)\.augusdogus\.workers\.dev(\/internal\/(?:buyer-)?search)$/u.exec(
      raw.url,
    );

  if (!matched) throw Error("The HTTP capture is outside the project search API.");

  if (url.pathname === "/internal/search")
    return {
      spec: Schema.decodeUnknownSync(Schema.fromJsonString(SearchSpec))(raw.requestBody, strict),
      hidden: [],
    };

  const { spec, access } = Schema.decodeUnknownSync(Schema.fromJsonString(buyerQuery))(
    raw.requestBody,
    strict,
  );

  const pagination =
    access.tier === "free"
      ? { page: 0, hitsPerPage: 24 }
      : { page: spec.page, hitsPerPage: Math.min(spec.hitsPerPage, 100) };

  return { spec: { ...spec, ...pagination }, hidden: [...new Set(access.hiddenSources)].sort() };
}

export function readCorpusWorker(
  worker: typeof CorpusWorker.Type,
  requestKey: string,
  inventoryIdentities?: readonly string[],
) {
  if (worker.kind === "slot") {
    if (inventoryIdentities)
      throw Error("Inventory identity evidence belongs to a private HTTP replay.");

    const bytes = pinned(worker.reply);
    const reply = Schema.decodeUnknownSync(Schema.fromJsonString(CandidateReply))(bytes, strict);

    if (
      bytes !== encodeCandidateReply(reply) ||
      reply.requestSha256 !== requestKey ||
      reply.startedAt < WINDOW_START + (reply.index + 1) * HOUR_MS ||
      reply.finishedAt >= EXPIRES
    )
      throw Error("The Worker slot did not return the requested scope in its active interval.");

    return {
      identity: ["slot", reply.windowStart, reply.index, reply.buyerSha256, reply.slot].join("/"),
      workerVersion: reply.workerVersion,
      invokedAt: null,
      startedAt: reply.startedAt,
      finishedAt: reply.finishedAt,
      result: reply.result,
    };
  }

  const http = Schema.decodeUnknownSync(Schema.fromJsonString(rawHttp))(
    pinned(worker.transcript),
    strict,
  );

  const log = readInvocation(pinned(worker.invocation));

  const event = log.$workers;
  const at = Schema.is(Schema.Natural)(log.timestamp) ? log.timestamp : Date.parse(log.timestamp);
  const ray = http.cfRay.split("-")[0];

  if (
    requestDigest(httpRequest(http)) !== requestKey ||
    !Number.isSafeInteger(at) ||
    at < http.startedAt ||
    at > http.finishedAt ||
    ray !== event.requestId ||
    event.event.request.url !== http.url ||
    new URL(http.url).hostname.split(".")[0] !== event.scriptName
  )
    throw Error("The HTTP response and Cloudflare invocation disagree.");

  const result = inventoryIdentities
    ? readPrivateCorpusPage(http.responseBody, inventoryIdentities)
    : Schema.decodeUnknownSync(Schema.fromJsonString(rawPage))(http.responseBody);

  return {
    identity: "ray/" + ray,
    workerVersion: event.scriptVersion.id,
    invokedAt: at,
    startedAt: http.startedAt,
    finishedAt: http.finishedAt,
    result,
  };
}
