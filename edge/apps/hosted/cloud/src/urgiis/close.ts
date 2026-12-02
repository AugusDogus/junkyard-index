import { URGIIS_TENANTS } from "@junkyard-index/crawlers/urgiis-tenant";
import { ordinaryOrigin } from "@junkyard-index/crawlers/urgiis-ordinary-origin";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sha256, type NativeArchive } from "../native-archive/body.ts";
import { readNativeAttempt } from "../native-archive/reader.ts";
import { type NativeAttempt } from "../native-archive/contract.ts";
import { chunkKey, publishedUrgiis, receiptChunk, urgiisFrontier } from "./chunk.ts";
import { urgiisReceiptTenant, urgiisCeiling } from "./route.ts";
import { ordinaryOwner } from "./ordinary.ts";

class UrgiisDayHeld extends Schema.TaggedError<UrgiisDayHeld>()("UrgiisDayHeld", {
  message: Schema.String,
}) {}

const hold = (message: string) => new UrgiisDayHeld({ message });
const empty = sha256("");

// Qualify source origin for one physical yard. Inventory publication and
// parity have separate receipts. The trusted published object comes from the
// exact root named by the ordinary source run, never an object-list winner.
export function closeUrgiisOrigin<E>(
  root: typeof publishedUrgiis.Type,
  yard: string,
  vercelSends: number,
  reports: ReadonlySet<string>,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) {
  return Effect.gen(function* () {
    const site = Object.values(URGIIS_TENANTS).find((t) => t.yard.code === yard);

    const start = Date.parse(root.schedule + "T00:00:00Z"),
      end = start + 86400000;

    if (
      !site ||
      !Number.isSafeInteger(start) ||
      root.startedAt < start ||
      root.completedAt < root.startedAt ||
      root.publishedAt < root.completedAt ||
      root.publishedAt >= end ||
      Date.now() < end + 800000 ||
      root.completed.length !== Object.keys(URGIIS_TENANTS).length ||
      root.completed.some((v, i) => v.code !== Object.values(URGIIS_TENANTS)[i]?.code) ||
      !root.refs.length
    )
      return yield* hold("The complete published run and elapsed UTC day are required.");

    if (site.code === "eagle" || site.code === "higgins")
      return yield* hold("The native capped-model hold requires complete new model evidence.");
    const verdict = root.completed.find((v) => v.code === site.code);

    if (
      !verdict ||
      !("accepted" in verdict) ||
      verdict.accepted < site.minimumInventory ||
      verdict.deferred
    )
      return yield* hold("The winning source cursor did not accept a fresh complete yard.");
    const reportsSeen = new Set<string>();
    let sender: NativeAttempt["stack"] | undefined;
    let seed: typeof receiptChunk.Type.seed;
    let before = root.initial;
    let state: string | null = null;
    const attempts: NativeAttempt[] = [];
    const hashes = new Map<string, string>();
    let final: typeof receiptChunk.Type | undefined;

    for (const ref of root.refs) {
      const bytes = yield* archive.readIfSize(chunkKey(root.runId, ref.sha256), ref.size);

      if (!bytes || bytes.length !== ref.size || sha256(bytes) !== ref.sha256)
        return yield* hold("A selected chunk is missing or differs from its digest.");

      const c = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(receiptChunk), {
        onExcessProperty: "error",
      })(new TextDecoder().decode(bytes));

      if (
        c.runId !== root.runId ||
        c.schedule !== root.schedule ||
        c.before !== before ||
        c.beforeState !== state ||
        !c.senders[yard] ||
        (sender !== undefined && c.senders[yard] !== sender) ||
        (final !== undefined && final.runKind !== c.runKind) ||
        final?.phase === "complete"
      )
        return yield* hold("A winning checkpoint is missing or ownership changed.");

      if (!final) {
        seed = c.seed;

        if (
          c.runKind === "cold"
            ? seed !== null
            : !seed ||
              !/^ingestion-runs\/[a-f0-9-]{36}\/urgiis\/checkpoint-state\/[^/]+$/.test(seed.path) ||
              seed.path.split("/")[1] === root.runId
        )
          return yield* hold("Missing winning prior census or incompatible cold fallback.");
      } else if (c.seed !== undefined)
        return yield* hold("The ordinary run changed its prior census.");

      for (const id of c.reportIds) {
        if (reportsSeen.has(id) || !reports.has(id))
          return yield* hold("A selected Vercel traffic report is missing or repeated.");
        reportsSeen.add(id);
      }

      sender = c.senders[yard];

      for (const r of c.attempts.filter((x) => x.yard === yard)) {
        const slot = urgiisFrontier(root.runId, c.before, r.position, yard, r.url);

        const a: NativeAttempt = {
          source: "urgiis",
          method: "GET",
          stack: r.stack,
          localYards: [yard],
          day: r.day,
          runId: root.runId,
          attemptId: r.attemptId,
          url: r.url,
          requestBodySha256: empty,
          logicalKeySha256: r.logicalKeySha256,
        };

        if (
          r.day !== root.schedule ||
          r.stack !== sender ||
          slot.attemptId !== a.attemptId ||
          slot.logicalKeySha256 !== a.logicalKeySha256 ||
          r.status !== 200 ||
          !r.sha256 ||
          hashes.has(a.attemptId) ||
          urgiisReceiptTenant(a) !== site
        )
          return yield* hold(
            "A yard response failed, repeated, or came from a different day, origin or sender.",
          );
        attempts.push(a);
        hashes.set(a.attemptId, r.sha256);
      }

      final = c;
      before = c.after;
      state = c.afterState;
    }

    if (
      final?.phase !== "complete" ||
      before !== root.terminal ||
      state !== root.stateHash ||
      JSON.stringify(final.completed) !== JSON.stringify(root.completed) ||
      !attempts.length ||
      attempts.length > urgiisCeiling[site.code] ||
      reports.size !== reportsSeen.size ||
      !sender ||
      vercelSends !== (sender === "vercel" ? attempts.length : 0)
    )
      return yield* hold(
        "The terminal checkpoint, physical request ceiling or independent Vercel traffic count does not match.",
      );

    if (!(yield* ordinaryOwner(archive, root.schedule, root.runId, yard, sender)))
      return yield* hold("The UTC yard owner differs from the accepted run.");
    const sql = yield* SqlClient.SqlClient;
    const host = "host:" + new URL(site.origin).hostname;

    const rows =
      yield* sql`SELECT a.id FROM crawl_budget.attempt a WHERE a.admitted_at >= to_timestamp(${start / 1000}) AND a.admitted_at < to_timestamp(${end / 1000}) AND
      (a.host_scope=${host} OR a.yard_scope IN (SELECT yard_scope FROM crawl_budget.inventory_route WHERE source='urgiis' AND local_yard=${yard}) OR EXISTS(SELECT 1 FROM crawl_budget.attempt_yard y JOIN crawl_budget.inventory_route r USING(yard_scope) WHERE y.attempt_id=a.id AND r.source='urgiis' AND r.local_yard=${yard}))`;

    if (rows.length !== attempts.length || rows.some((row) => !hashes.has(String(row.id))))
      return yield* hold("Shared host/yard debits include missing, extra or losing attempts.");

    let last = 0;

    const origin = ordinaryOrigin(
      site,
      attempts.map((a) => a.url),
      final.runKind === "cold",
    );

    for (const [i, a] of attempts.entries()) {
      const doc = yield* readNativeAttempt(a, archive);

      if (doc.kind !== "document" || doc.sha256 !== hashes.get(a.attemptId))
        return yield* hold(
          "The selected native document differs from the finished admitted response.",
        );

      const began = Date.parse(doc.admittedAt),
        finished = Date.parse(doc.finishedAt);

      if (
        began < root.startedAt ||
        finished > root.completedAt ||
        (last && began - last < Math.max(site.pacingMs, 3500))
      )
        return yield* hold("A physical request falls outside the ordinary run or its pacing gap.");
      last = finished;
      yield* Effect.try(() => {
        const html = new TextDecoder("utf-8", { fatal: true }).decode(doc.bytes);

        origin.document(i, html);
      });
    }

    if ((yield* Effect.try(() => origin.finish())) !== root.freshPages[yard])
      return yield* hold("Fresh native page records differ from the winning published census.");

    return {
      source: "urgiis",
      yard,
      day: root.schedule,
      runId: root.runId,
      workerSends: sender === "cloudflare" ? attempts.length : 0,
      vercelSends,
      priorCensus: seed ?? null,
      ordinaryCeiling: urgiisCeiling[site.code],
      acceptedByVercel: verdict.accepted,
      origin: sender,
    };
  });
}
