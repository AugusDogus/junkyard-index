import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { collectHollanderPage, validateHollanderPage } from "./census-page.ts";
import { HollanderRow, type HollanderPage } from "./roster.ts";
import { HOLLANDER_YARDS } from "./yards.ts";
import { streamHollanderRoster } from "./streaming-roster.ts";

interface Run {
  day: string;
  runId: string;
}

interface RosterReceipt {
  phase: "opening" | "closing";
  yard: string;
  attemptId: string;
  startedAt: number;
  bytes: number;
  sha256: string;
}

export const rawBodyKey = (day: string, runId: string, sha256: string) =>
  `archive/hollanderstores/${day}/${runId}/bodies/${sha256}`;

export function observedCardKey(runId: string, sentAt: number, attemptId: string, bytes: number) {
  if (bytes > 16 * 1024 * 1024)
    return "archive/observed-large/hollanderstores/" + attemptId + "/body";
  const day = new Date(sentAt).toISOString().slice(0, 10);

  return "archive/observed/hollanderstores/" + day + "/" + runId + "/" + attemptId + "/body";
}

export const digestBytes = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

export interface HollanderArchive {
  read(key: string, maxBytes: number): Promise<Uint8Array>;
  putIfAbsent(key: string, bytes: Uint8Array): Promise<void>;
}

export interface HollanderPiece {
  key: string;
  bytes: number;
  sha256: string;
}

export async function verifiedBytes(archive: HollanderArchive, piece: HollanderPiece) {
  const bytes = await archive.read(piece.key, piece.bytes);

  if (bytes.length !== piece.bytes || digestBytes(bytes) !== piece.sha256)
    throw new Error("Hollander archive bytes differ from their winning receipt: " + piece.key);

  return bytes;
}

function ordinaryPageKey(winner: Run, receipt: RosterReceipt) {
  const prefix = `staging/hollanderstores/${winner.day}/${winner.runId}`;

  return `${prefix}/${receipt.phase}/${receipt.yard}/${receipt.attemptId}/${receipt.sha256}.page.json`;
}

export async function parseStreamedRoster(
  archive: Pick<HollanderArchive, "putIfAbsent">,
  winner: Run,
  receipt: RosterReceipt,
  stream: ReadableStream<Uint8Array>,
) {
  const yard = HOLLANDER_YARDS.find((candidate) => candidate.code === receipt.yard);

  if (!yard) throw new Error("Hollander archive parser requires a registered card yard.");

  return storePage(archive, winner, receipt, await streamHollanderRoster(yard, stream, receipt));
}

export async function parseOrdinaryRoster(
  archive: HollanderArchive,
  winner: Run,
  receipt: RosterReceipt,
) {
  const yard = HOLLANDER_YARDS.find((candidate) => candidate.code === receipt.yard);

  if (!yard) throw new Error("Hollander archive parser requires a registered card yard.");

  const raw = await verifiedBytes(archive, {
    key: observedCardKey(winner.runId, receipt.startedAt, receipt.attemptId, receipt.bytes),
    bytes: receipt.bytes,
    sha256: receipt.sha256,
  });

  const page = await Effect.runPromise(
    collectHollanderPage(yard, async (number) => {
      if (number !== 1) throw new Error("Unexpected page for admitted Hollander card receipt.");

      return new TextDecoder("utf-8", { fatal: true }).decode(raw);
    }),
  );

  return storePage(archive, winner, receipt, page);
}

async function storePage(
  archive: Pick<HollanderArchive, "putIfAbsent">,
  winner: Run,
  receipt: RosterReceipt,
  page: HollanderPage,
) {
  const body = new TextEncoder().encode(JSON.stringify(page));
  const key = ordinaryPageKey(winner, receipt);

  if (body.byteLength > 32 * 1024 * 1024)
    throw new Error("Hollander normalized page exceeds its source checkpoint bound.");

  await archive.putIfAbsent(key, body);

  return { key, bytes: body.byteLength, sha256: digestBytes(body) };
}

const pageSchema = Schema.Struct({
  yard: Schema.String,
  total: Schema.Int,
  rows: Schema.Array(HollanderRow),
});

export async function readOrdinaryPage(
  archive: HollanderArchive,
  winner: Run,
  receipt: RosterReceipt,
  piece: HollanderPiece,
) {
  const yard = HOLLANDER_YARDS.find((candidate) => candidate.code === receipt.yard);

  if (
    !yard ||
    piece.key !== ordinaryPageKey(winner, receipt) ||
    !Number.isSafeInteger(piece.bytes) ||
    piece.bytes < 1 ||
    piece.bytes > 32 * 1024 * 1024
  )
    throw new Error("Invalid normalized Hollander page receipt.");
  const raw = await verifiedBytes(archive, piece);
  const json = new TextDecoder("utf-8", { fatal: true }).decode(raw);

  const page = Schema.decodeUnknownSync(Schema.fromJsonString(pageSchema))(json, {
    onExcessProperty: "error",
  });

  validateHollanderPage(yard, page);

  return page;
}
