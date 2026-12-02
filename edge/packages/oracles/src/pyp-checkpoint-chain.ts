import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { PypDailyError, PypDayManifest, PypReceipt } from "@junkyard-index/crawlers/pyp-daily";
import { pypDay, pypDigest, pypRunId, type PypPublication } from "./pyp-publication.ts";

export const failPypClose = (message: string) => new PypDailyError({ message });

export const pypHash = (body: Uint8Array | string) =>
  createHash("sha256").update(body).digest("hex");

const checkpoint = Schema.Struct({
  version: Schema.Literal(1),
  source: Schema.Literal("pyp"),
  day: pypDay,
  checkpoint: Schema.Struct({
    runId: pypRunId,
    sourceRunId: Schema.NonEmptyString,
    sourceStartedAt: Schema.Natural,
    priorHead: Schema.NullOr(pypDigest),
    priorPages: Schema.Natural,
    pages: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
    status: Schema.Literals(["paused", "complete"]),
    restart: Schema.Literal(false),
    snapshot: Schema.NullOr(Schema.Struct({ pathname: Schema.NonEmptyString, sha256: pypDigest })),
  }),
  directory: PypReceipt,
  pages: Schema.Array(
    Schema.Struct({ yard: Schema.NonEmptyString, page: Schema.Natural, body: PypReceipt }),
  ),
});

export type PypCheckpoint = typeof checkpoint.Type;

export type ReadPypObject = (
  path: string,
  limit: number,
) => Effect.Effect<Uint8Array, PypDailyError>;

export function loadPypChain(
  day: string,
  runId: string,
  trusted: PypPublication,
  read: ReadPypObject,
) {
  return Effect.gen(function* () {
    const start = Date.parse(day + "T00:00:00Z");
    const codes = trusted.cursor.storeCodes;

    if (
      !Number.isFinite(start) ||
      new Date(start).toISOString().slice(0, 10) !== day ||
      trusted.runId !== runId ||
      trusted.sourceRunId !== runId + ":pyp" ||
      trusted.startedAt < start ||
      trusted.completedAt < trusted.startedAt ||
      trusted.completedAt >= start + 86400000 ||
      trusted.publishedAt < trusted.completedAt ||
      trusted.pages < codes.length ||
      trusted.cursor.storeIndex !== codes.length ||
      codes.some((code, i) => i > 0 && code <= (codes[i - 1] ?? ""))
    )
      return yield* failPypClose(
        "PYP publication identity, source day or terminal frozen cursor is inconsistent.",
      );

    const prefix = "archive/pyp/" + day + "/" + runId;
    const snapshotPrefix = "ingestion-runs/" + runId + "/pyp/";
    const reverse: PypCheckpoint[] = [];
    const paths = new Set<string>();
    let cumulative = trusted.pages;
    let metadataBytes = 0;
    let head: string | null = trusted.head;

    while (head !== null) {
      const body: Uint8Array = yield* read(prefix + "/checkpoints/" + head, 128 * 1024);
      metadataBytes += body.byteLength;

      if (
        body.byteLength === 0 ||
        body.byteLength > 128 * 1024 ||
        metadataBytes > 32 * 1024 * 1024 ||
        pypHash(body) !== head
      )
        return yield* failPypClose(
          "PYP checkpoint exceeds the close budget or differs from its winning hash.",
        );

      const link: PypCheckpoint = yield* Effect.try({
        try: () =>
          Schema.decodeUnknownSync(Schema.fromJsonString(checkpoint), {
            onExcessProperty: "error",
          })(new TextDecoder("utf-8", { fatal: true }).decode(body)),
        catch: () =>
          failPypClose("PYP checkpoint bytes could not be decoded as the producer's link."),
      });

      const saved: PypCheckpoint["checkpoint"] = link.checkpoint;

      if (
        link.day !== day ||
        saved.runId !== runId ||
        saved.sourceRunId !== trusted.sourceRunId ||
        saved.sourceStartedAt !== trusted.startedAt ||
        saved.status !== (reverse.length ? "paused" : "complete") ||
        link.pages.length !== saved.pages ||
        saved.priorPages + saved.pages !== cumulative ||
        (saved.priorPages === 0) !== (saved.priorHead === null)
      )
        return yield* failPypClose(
          "PYP checkpoint chain skips a winning page, changes run, or has an invalid terminal marker.",
        );

      if (saved.snapshot) {
        const path = saved.snapshot.pathname;

        if (
          !path.startsWith(snapshotPrefix) ||
          !/^[a-zA-Z0-9._-]+\.gz$/.test(path.slice(snapshotPrefix.length)) ||
          paths.has(path)
        )
          return yield* failPypClose(
            "PYP checkpoint has an invalid or repeated ordinary snapshot pathname.",
          );
        paths.add(path);
      }

      reverse.push(link);
      cumulative = saved.priorPages;
      head = saved.priorHead;
    }

    const allPaths = [...paths].reverse();
    // Ordinary cleanup removes registered Blob names from the front after the run is released.
    const dropped = allPaths.length - trusted.paths.length;

    if (
      cumulative !== 0 ||
      dropped < 0 ||
      (trusted.activeSlot !== null && dropped !== 0) ||
      trusted.paths.some((path, i) => path !== allPaths[dropped + i])
    )
      return yield* failPypClose(
        "The winning PYP link pathnames differ from the ordinary registered snapshot suffix.",
      );

    const links = reverse.reverse();

    const manifest: PypDayManifest = {
      version: 1,
      source: "pyp",
      day,
      runId,
      startedAt: trusted.startedAt,
      closedAt: trusted.completedAt,
      chunks: links.map(({ directory, pages }) => ({ directory, pages })),
    };

    if (Buffer.byteLength(JSON.stringify(manifest)) > 16 * 1024 * 1024)
      return yield* failPypClose("PYP manifest exceeds the private replay Workflow size limit.");

    return { links, manifest, prefix };
  });
}
