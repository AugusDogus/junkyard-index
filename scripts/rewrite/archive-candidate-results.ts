import { archiveWindowArgument } from "./search-window-argument";
import {
  FIRST_SEARCH_WINDOW,
  type SearchWindowStart,
} from "../../src/lib/search-observation-period";
import { receiptWindow } from "../../src/server/rewrite-receipts/window";
import { Redis } from "@upstash/redis";
import { join } from "node:path";
import { z } from "zod/v4";
import { DIGEST } from "../../src/server/rewrite-receipts/receipt";
import {
  admissionKey,
  ledgerKey,
  slotPath,
} from "../../src/server/rewrite-candidate/ledger";
import {
  SUPPLEMENT_BYTES,
  supplementPath,
} from "../../src/server/rewrite-candidate/supplement";
import { REPLY_BYTES } from "../../src/server/rewrite-candidate/stage";
import {
  diskCopy,
  modes,
  preserve,
  privateDirectory,
  privateStageStore,
  retainFixedBlobs,
  type SourceStageStore,
} from "./fixed-blob-archive";

const series = z.enum(["slots", "witness"]);
type Series = z.infer<typeof series>;
const hours = Array.from({ length: 48 }, (_, i) => i);
const slots = Array.from({ length: 16 }, (_, i) => i);
const hash = z.string().regex(DIGEST);
const claim = z.string().regex(/^[a-f0-9]{64}:(?:pending|[a-f0-9]{64})$/u);
const witnessState = z.string().regex(/^(?:pending|stored):[a-f0-9]{64}$/u);
const row = z.strictObject({
  admission: hash.nullable(),
  predicates: z.array(hash.nullable()).length(2),
  slots: z.array(claim.nullable()).length(16),
  witness: witnessState.nullable(),
});
const saved = z.array(row).length(48);
type ReadState = (
  index: number,
) => Promise<{ admission: unknown; slots: unknown; witness: unknown }>;
const ledgerField = /^(?:slot:(?:[0-9]|1[0-5])|predicate:[01])$/u;
function candidateFields(reply: unknown, hour: number) {
  // With automaticDeserialization disabled, HGETALL returns alternating strings.
  const pairs = z
    .array(z.string())
    .max(2 * (slots.length + 2))
    .parse(reply)
    .values();
  const fields = new Map<string, string>();
  for (const key of pairs) {
    const value = pairs.next().value;
    if (value === undefined || !ledgerField.test(key) || fields.has(key))
      throw Error(
        "Invalid candidate HGETALL reply for hour " +
          hour +
          ". Expected unique slot and predicate field/value pairs.",
      );
    fields.set(key, value);
  }
  return fields;
}
export async function retainCandidateResults(
  mode: z.infer<typeof modes>,
  kind: Series,
  directory: string,
  store: SourceStageStore,
  readState: ReadState,
  now: number,
  clock = () => now,
  windowStart: SearchWindowStart = FIRST_SEARCH_WINDOW,
) {
  const { writeEnd, auditEnd, blobPrefix } = receiptWindow(windowStart);
  if (now < writeEnd) throw Error("Candidate collection window is still open.");
  if (mode === "archive" && now >= auditEnd)
    throw Error("Candidate Redis state expired before archival.");
  await privateDirectory(directory, mode === "archive");
  const file = join(directory, "candidate-ledger.json");
  const codec = z.strictObject({
    windowStart: z.literal(windowStart),
    rows: saved,
  });
  const encode = (rows: z.infer<typeof saved>) =>
    windowStart === FIRST_SEARCH_WINDOW
      ? saved.parse(rows)
      : codec.parse({ windowStart, rows });
  if (mode === "archive") {
    const rows = [];
    for (const i of hours) {
      const current = await readState(i);
      const fields = candidateFields(current.slots, i);
      rows.push(
        row.parse({
          admission: current.admission,
          witness: current.witness,
          predicates: [
            fields.get("predicate:0") ?? null,
            fields.get("predicate:1") ?? null,
          ],
          slots: slots.map((s) => fields.get("slot:" + s) ?? null),
        }),
      );
    }
    if (clock() >= auditEnd)
      throw Error("Candidate Redis state expired during archival.");
    await preserve(file, Buffer.from(JSON.stringify(encode(rows))));
  }
  const data: unknown = JSON.parse(
    (await diskCopy(file, 192 * 1024)).toString("utf8"),
  );
  const ledger =
    windowStart === FIRST_SEARCH_WINDOW
      ? saved.parse(data)
      : codec.parse(data).rows;
  const slotSeries = kind === "slots";
  const paths = hours.flatMap((i) =>
    slotSeries
      ? slots.map((s) => blobPrefix + slotPath(i, s))
      : [blobPrefix + supplementPath(i)],
  );
  const verifyStamp = (position: number, digest: string | null) => {
    const state = slotSeries
      ? ledger[Math.floor(position / 16)]?.slots[position % 16]
      : ledger[position]?.witness;
    if (!state) return;
    const [prefix, value] = state.split(":");
    if (slotSeries && value === "pending") return;
    if (!slotSeries && prefix === "pending" && digest === null) return;
    if (digest !== value)
      throw Error(
        "Archived candidate bytes disagree with the Redis ledger at " +
          paths[position],
      );
  };
  return retainFixedBlobs(mode, directory, store, now, {
    windowStart,
    count: slotSeries ? 768 : 48,
    paths,
    limit: slotSeries ? REPLY_BYTES : SUPPLEMENT_BYTES,
    verifyStamp,
  });
}
if (import.meta.main) {
  const [mode, kind, directory, start = FIRST_SEARCH_WINDOW] = z
    .tuple([modes, series, z.string().min(1), archiveWindowArgument])
    .parse(process.argv.slice(2));
  const { statusKey } = receiptWindow(start);
  const token = z.string().min(1).parse(process.env.BLOB_READ_WRITE_TOKEN);
  const redis =
    mode === "archive"
      ? new Redis({
          url: z.url().parse(process.env.UPSTASH_REDIS_REST_URL),
          token: z.string().min(1).parse(process.env.UPSTASH_REDIS_REST_TOKEN),
          automaticDeserialization: false,
          retry: { retries: 0 },
          signal: () => AbortSignal.timeout(10000),
        })
      : null;
  const readState: ReadState = async (i) => {
    if (!redis)
      throw Error("Redis is only read during the private archival window.");
    const [admission, slots, witness] = await Promise.all([
      redis.get(admissionKey(i, start)),
      redis.hgetall(ledgerKey(i, start)),
      redis.get(statusKey(supplementPath(i))),
    ]);
    return { admission, slots, witness };
  };
  console.log(
    await retainCandidateResults(
      mode,
      kind,
      directory,
      privateStageStore(
        token,
        kind === "slots" ? REPLY_BYTES : SUPPLEMENT_BYTES,
      ),
      readState,
      Date.now(),
      Date.now,
      start,
    ),
  );
}
