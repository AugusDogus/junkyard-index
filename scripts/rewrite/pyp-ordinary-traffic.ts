import { createHash } from "node:crypto";
import { z } from "zod/v4";

const count = z.int().nonnegative();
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
  host: z.string(),
  yard: z.string().optional(),
  transport: z.enum(["browser", "http"]),
  outcome,
  count: z.int().positive(),
});
const archive = z.object({
  stack: z.literal("vercel"),
  from: z.iso.datetime(),
  until: z.iso.datetime(),
  reports: z.array(
    z.object({
      report: z.object({
        id: z.uuid(),
        stack: z.literal("vercel"),
        source: z.string(),
        rows: z.array(row),
      }),
    }),
  ),
});
const manifest = z.object({
  prefix: z.literal("v1/vercel/"),
  from: z.iso.datetime(),
  until: z.iso.datetime(),
  objects: count,
  matchedManifests: z.literal(2),
  rawSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

type Sent = { yard: string | null; status: number | null; challenge: boolean };
function bucket({ yard, status, challenge }: Sent) {
  return JSON.stringify([yard, status, challenge]);
}

export function verifyPypTrafficArchive(
  day: string,
  sends: readonly Sent[],
  bytes: Uint8Array,
  owner: unknown,
) {
  const custody = manifest.parse(owner);
  if (createHash("sha256").update(bytes).digest("hex") !== custody.rawSha256)
    throw Error(
      "Ordinary crawl report archive differs from the owner's retained digest.",
    );
  const saved = archive.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
  const start = Date.parse(day + "T00:00:00Z");
  if (
    saved.from !== custody.from ||
    saved.until !== custody.until ||
    Date.parse(saved.from) > start ||
    Date.parse(saved.until) < start + 86400000 ||
    saved.reports.length !== custody.objects
  )
    throw Error(
      "Ordinary archive lacks the complete PYP UTC day or listed report count.",
    );
  const counts = new Map<string, number>();
  for (const s of sends) {
    const k = bucket(s);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const reportIds = new Set<string>();
  for (const { report } of saved.reports) {
    if (reportIds.has(report.id))
      throw Error("Repeated ordinary report identity.");
    reportIds.add(report.id);
    for (const r of report.rows) {
      if (r.utcDay !== start / 86400000 || r.outcome.kind === "cached")
        continue;
      if (report.source === "pyp" && r.host !== "www.pyp.com")
        throw Error("The PYP report includes an unaccounted host.");
      if (r.host !== "www.pyp.com") continue;
      if (report.source !== "pyp" || r.transport !== "http")
        throw Error(
          "Another source or transport sent to the PYP host. Reconcile the full day.",
        );
      const response = r.outcome.kind === "response" ? r.outcome : null;
      const k = bucket({
        yard: r.yard ?? null,
        status: response?.status ?? null,
        challenge: response?.challenge ?? false,
      });
      counts.set(k, (counts.get(k) ?? 0) - r.count);
    }
  }
  if ([...counts.values()].some((n) => n !== 0))
    throw Error(
      "PYP step sends differ from the full ordinary host report by store or response outcome.",
    );
  return custody.objects;
}
