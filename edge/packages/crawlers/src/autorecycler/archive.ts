import { createHash } from "node:crypto";
import { Schema } from "effect";
import type { AutoRecyclerDocument } from "./daily.ts";
import {
  autoRecyclerDocumentKey,
  autoRecyclerDestination,
  autoRecyclerLocalYards,
  autoRecyclerScope,
} from "./request.ts";

const uuid = Schema.String.check(Schema.isUUID(4));
const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const epoch = Schema.Natural.check(Schema.isLessThanOrEqualTo(8640000000000000));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const logical = Schema.NonEmptyString.check(Schema.isMaxLength(256));

const response = Schema.Struct({
  key: logical,
  id: uuid,
  stack: Schema.Literals(["vercel", "cloudflare"]),
  method: Schema.Literals(["GET", "POST"]),
  url: Schema.NonEmptyString.check(Schema.isMaxLength(2048)),
  requestBodySha256: hash,
  localYards: Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(1000)),
  status: Schema.Literal(200),
  challenge: Schema.Literal(false),
  complete: Schema.Literal(true),
  sent: epoch,
  received: epoch,
  finished: epoch,
  sha256: hash,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16777216 })),
});

export const AutoRecyclerArchive = Schema.Struct({
  runId: uuid,
  day,
  asOf: epoch,
  documents: Schema.NonEmptyArray(response).check(Schema.isMaxLength(2200)),
});

export type AutoRecyclerArchive = typeof AutoRecyclerArchive.Type;

export const AutoRecyclerInvocation = Schema.Struct({ day, runId: uuid, manifest: hash });

export type AutoRecyclerInvocation = typeof AutoRecyclerInvocation.Type;

export type AutoRecyclerResponse = typeof response.Type;

export const autoRecyclerDigest = (body: Uint8Array | string) =>
  createHash("sha256").update(body).digest("hex");

export const autoRecyclerDay = (asOf: number) =>
  new Date(asOf - 7 * 3600000).toISOString().slice(0, 10);

export function openAutoRecyclerArchive(input: AutoRecyclerInvocation, bytes: Uint8Array) {
  if (bytes.length > 2 * 1024 * 1024 || autoRecyclerDigest(bytes) !== input.manifest)
    throw new Error("AutoRecycler manifest checksum or length differs");

  const archive = Schema.decodeUnknownSync(Schema.fromJsonString(AutoRecyclerArchive))(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    { onExcessProperty: "error" },
  );

  if (
    input.day !== archive.day ||
    input.runId !== archive.runId ||
    autoRecyclerDay(archive.asOf) !== archive.day
  )
    throw new Error("AutoRecycler manifest belongs to a different ingestion day or run");
  const end = Date.parse(archive.day + "T07:00:00Z") + 86400000;
  const entries = new Map<string, AutoRecyclerResponse>();
  const attempts = new Set<string>();
  const consumed = new Set<string>();
  const quota: number[] = [];
  let lastFinished = -Infinity;

  for (const doc of archive.documents) {
    const url = URL.parse(doc.url);

    if (
      !url ||
      !["app.autorecycler.io", "ario.autorecycler.io", "zqfzqcyteuemzbnwtmcr.supabase.co"].includes(
        url.hostname,
      ) ||
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      url.hash
    )
      throw new Error("Foreign AutoRecycler physical destination");

    if (
      entries.has(doc.key) ||
      attempts.has(doc.id) ||
      doc.sent < archive.asOf ||
      doc.received < doc.sent ||
      doc.finished < doc.received ||
      doc.finished >= end
    )
      throw new Error("Duplicate, out-of-window or contradictory AutoRecycler receipt");

    if (url.hostname !== "app.autorecycler.io") {
      if (doc.sent < lastFinished + 2200) throw new Error("Ario responses violate serial pacing");

      while (quota.length && doc.sent >= (quota[0] ?? 0) + 3601000) quota.shift();

      if (quota.length >= 48) throw new Error("Ario receipts exceed the rolling request budget");
      quota.push(doc.sent);
      lastFinished = doc.finished;
    }

    entries.set(doc.key, doc);
    attempts.add(doc.id);
  }

  // The public bundle may contain keys and is never archived. Its two physical
  // observations still contribute to shared pacing and quota.
  const boot = entries.get("ario/bootstrap");
  const bundle = entries.get("ario/bundle");

  if (
    !boot ||
    !bundle ||
    boot.url !== "https://ario.autorecycler.io/" ||
    boot.method !== "GET" ||
    bundle.method !== "GET" ||
    !/^https:\/\/ario\.autorecycler\.io\/assets\/index-[\w-]+\.js$/.test(bundle.url) ||
    bundle.sent < boot.finished
  )
    throw new Error("Missing Ario public bootstrap observations");
  consumed.add(boot.key);
  consumed.add(bundle.key);
  let lastRankFinish = bundle.finished;

  return {
    archive,
    read(request: AutoRecyclerDocument) {
      const key = autoRecyclerDocumentKey(request),
        entry = entries.get(key);

      const native = autoRecyclerDestination(request);

      const localYards = autoRecyclerLocalYards(autoRecyclerScope(request));

      if (
        !entry ||
        native.method !== entry.method ||
        native.url !== entry.url ||
        JSON.stringify(localYards) !== JSON.stringify(entry.localYards) ||
        (native.method === "GET" && entry.requestBodySha256 !== autoRecyclerDigest(""))
      )
        throw new Error("Missing or wrong native AutoRecycler observation: " + key);

      if (consumed.has(key)) throw new Error("Repeated logical AutoRecycler observation: " + key);

      if (request.kind === "directory" || request.kind === "ranks") {
        if (entry.sent < lastRankFinish) throw new Error("Ario phase order failed: " + key);
        lastRankFinish = entry.finished;
      }

      consumed.add(key);

      return entry;
    },
    close() {
      if (consumed.size !== entries.size)
        throw new Error("Unused AutoRecycler source receipts remain");
    },
  };
}

export function autoRecyclerResponseBody(entry: AutoRecyclerResponse, bytes: Uint8Array) {
  if (bytes.byteLength !== entry.bytes || autoRecyclerDigest(bytes) !== entry.sha256)
    throw new Error("AutoRecycler source body length or checksum differs");

  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
