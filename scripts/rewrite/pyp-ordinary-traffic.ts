import { createHash } from "node:crypto";
import { z } from "zod/v4";

export const pypHost = z.enum([
  "www.pyp.com",
  "pyp.com",
  "www.lkqpickyourpart.com",
  "lkqpickyourpart.com",
]);
const stack = z.enum(["vercel", "cloudflare"]);
const count = z.int().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const outcome = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("response"),
    status: z.int().min(100).max(599),
    challenge: z.boolean(),
  }),
  z.object({ kind: z.literal("unanswered") }),
  z.object({ kind: z.literal("cached") }),
]);
const row = z.object({
  utcDay: count,
  host: z.string().regex(/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/),
  yard: z.string().min(1).optional(),
  transport: z.enum(["browser", "http"]),
  outcome,
  count: z.int().positive(),
});
const window = z.object({ from: z.iso.datetime(), until: z.iso.datetime() });
const reportSchema = z.object({
  id: z.uuid(),
  stack,
  source: z.string().min(1),
  rows: z.array(row).min(1),
});
const archive = window.extend({
  stack,
  reports: z.array(
    z.object({
      uploadedAt: z.iso.datetime(),
      etag: z.string().regex(/^"[a-f0-9]{32}"$/),
      report: z.unknown(),
    }),
  ),
});
const custody = window.extend({
  version: z.literal(1),
  bucket: z.literal(
    "junkyard-index-rewrite-crawlreports-parallel-yklfa3miff2tcgnc",
  ),
  prefix: z.string(),
  capturedAt: z.iso.datetime(),
  readPermission: z.literal("object-read-only"),
  objects: count,
  objectBytes: count,
  firstListPages: z.int().positive(),
  secondListPages: z.int().positive(),
  matchedManifests: z.literal(2),
  rawSha256: digest,
  manifestSha256: digest,
});

export type PypSend = {
  host: z.infer<typeof pypHost>;
  yard: string | null;
  status: number | null;
  challenge: boolean;
  attemptId: string;
  startedAt: number;
  finishedAt: number;
};

const group = (
  host: string,
  yard: string | null,
  status: number | null,
  challenge: boolean,
) => JSON.stringify([host, yard, status, challenge]);

export function verifyPypTrafficArchive(
  expectedStack: z.infer<typeof stack>,
  day: string,
  sends: readonly PypSend[],
  bytes: Uint8Array,
  owner: unknown,
) {
  const proof = custody.parse(owner);
  const saved = archive.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
  const start = Date.parse(day + "T00:00:00Z");
  const end = Date.parse(proof.until);
  if (
    createHash("sha256").update(bytes).digest("hex") !== proof.rawSha256 ||
    proof.prefix !== "v1/" + expectedStack + "/" ||
    saved.stack !== expectedStack ||
    saved.from !== proof.from ||
    saved.until !== proof.until ||
    Date.parse(proof.from) !== start ||
    end < start + 86400000 + 800000 ||
    Date.parse(proof.capturedAt) < end ||
    Date.parse(proof.capturedAt) > Date.now() ||
    saved.reports.length !== proof.objects
  )
    throw Error(
      "Missing closed full-day report custody for " + expectedStack + ".",
    );
  const counts = new Map<string, number>();
  for (const s of sends) {
    const key = group(s.host, s.yard, s.status, s.challenge);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const ids = new Set<string>();
  const listing = [];
  let objectBytes = 0;
  for (const entry of saved.reports) {
    const report = reportSchema.parse(entry.report);
    const uploadedAt = entry.uploadedAt;
    const original = JSON.stringify(entry.report);
    if (
      '"' + createHash("md5").update(original).digest("hex") + '"' !==
      entry.etag
    )
      throw Error(
        "Stored report ETag differs from the captured bytes: " + report.id,
      );
    const size = Buffer.byteLength(original);
    listing.push([
      proof.prefix + report.source + "/" + report.id + ".json",
      uploadedAt,
      entry.etag,
      size,
    ]);
    objectBytes += size;
    const uploaded = Date.parse(uploadedAt);
    if (
      report.stack !== expectedStack ||
      ids.has(report.id) ||
      uploaded < start ||
      uploaded >= end
    )
      throw Error(
        "Foreign, duplicate or out-of-window report in " + expectedStack + ".",
      );
    ids.add(report.id);
    for (const r of report.rows) {
      if (r.utcDay !== start / 86400000 || r.outcome.kind === "cached")
        continue;
      if (!pypHost.safeParse(r.host).success) {
        if (report.source === "pyp")
          throw Error("PYP sent to an unaccounted host.");
        continue;
      }
      if (
        expectedStack !== "vercel" ||
        report.source !== "pyp" ||
        r.transport !== "http"
      )
        throw Error(
          "Another sender used PYP host " +
            r.host +
            " on " +
            expectedStack +
            ".",
        );
      const response = r.outcome.kind === "response" ? r.outcome : null;
      const key = group(
        r.host,
        r.yard ?? null,
        response?.status ?? null,
        response?.challenge ?? false,
      );
      counts.set(key, (counts.get(key) ?? 0) - r.count);
    }
  }
  if (
    createHash("sha256").update(JSON.stringify(listing)).digest("hex") !==
      proof.manifestSha256 ||
    objectBytes !== proof.objectBytes
  )
    throw Error(
      "Report objects differ from the two retained prefix listings for " +
        expectedStack +
        ".",
    );
  if ([...counts.values()].some((n) => n !== 0))
    throw Error(
      "PYP step sends differ from the full ordinary host report by alias, store or outcome.",
    );
  return proof.objects;
}
