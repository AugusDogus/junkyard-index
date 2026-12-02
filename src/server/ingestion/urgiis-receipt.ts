import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const sender = z.enum(["cloudflare", "vercel"]);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

// Stored inside the staged snapshot selected by the normal cursor CAS. A
// competing chunk can upload native bodies, but cannot select those bodies.
export const UrgiisChunkReceipt = z.object({
  version: z.literal(1),
  runId: z.string().uuid(),
  schedule: day,
  senders: z.record(z.string(), sender),
  reportIds: z.array(z.string().uuid()),
  seed: z
    .object({ path: z.string(), stateHash: z.string() })
    .nullable()
    .optional(),
  before: z.string(),
  after: z.string(),
  beforeState: z.string().nullable(),
  afterState: z.string().nullable(),
  runKind: z.enum(["cold", "recovery", "incremental"]),
  phase: z.enum(["opening", "closing", "ready", "complete"]),
  completed: z.array(
    z.union([
      z.object({
        code: z.string(),
        accepted: z.number().int().positive(),
        deferred: z.number().int().positive().optional(),
      }),
      z.object({ code: z.string(), blocked: z.string() }),
    ]),
  ),
  attempts: z
    .array(
      z.object({
        position: z.number().int().nonnegative(),
        stack: sender,
        yard: z.string(),
        url: z.string().url(),
        day,
        attemptId: z.string().uuid(),
        logicalKeySha256: digest,
        status: z.number().int().min(100).max(599),
        sha256: digest.nullable(),
      }),
    )
    .max(64),
});
export type UrgiisChunkReceipt = z.infer<typeof UrgiisChunkReceipt>;

export const UrgiisReceiptRef = z.object({
  sha256: digest,
  size: z.number().int().min(1).max(131072),
});
export type UrgiisReceiptRef = z.infer<typeof UrgiisReceiptRef>;
export const urgiisReceiptPath = (ref: UrgiisReceiptRef | undefined) =>
  ref ? "native-" + ref.sha256 + "-" + ref.size + "/" : "";

export function urgiisWinningRefs(paths: readonly string[]) {
  return paths.flatMap((path) => {
    const match = /\/native-([a-f0-9]{64})-([1-9]\d{0,5})\/[^/]+$/.exec(path);
    return match
      ? [UrgiisReceiptRef.parse({ sha256: match[1], size: Number(match[2]) })]
      : [];
  });
}

// A winning chunk with no inventory payload needs only its R2 receipt pointer.
// Keep it in the same cursor CAS as inventory blobs, without a Blob operation.
export const urgiisReceiptOnly = (runId: string, ref: UrgiisReceiptRef) =>
  "ingestion-runs/" +
  runId +
  "/urgiis/" +
  urgiisReceiptPath(ref) +
  "receipt-" +
  crypto.randomUUID();

export const isUrgiisReceiptOnly = (path: string) =>
  /^ingestion-runs\/[^/]+\/urgiis\/native-[a-f0-9]{64}-[1-9]\d{0,5}\/receipt-[a-f0-9-]{36}$/.test(
    path,
  );
