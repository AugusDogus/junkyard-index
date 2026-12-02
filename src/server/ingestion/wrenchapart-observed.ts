import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { z } from "zod";
import { WrenchApartCursorSchema } from "./wrenchapart-cursor";

const maxBodyBytes = 8_000_000;
const day = z.string().date();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

export const WrenchApartChunkReceipt = z
  .object({
    day,
    afterLocationId: z.number().int().nonnegative(),
    locationId: z.number().int().positive(),
    sha256,
  })
  .strict();
export type WrenchApartChunkReceipt = z.infer<typeof WrenchApartChunkReceipt>;

type NativeResponse = {
  url: string;
  status: 200;
  receivedAt: number;
  contentRange: null;
  link: null;
  bytes: number;
  sha256: string;
};

type CapturedResponse = { receipt: NativeResponse; body: Buffer };

export interface WrenchApartChunkArchive {
  version: 1;
  day: string;
  runId: string;
  afterLocationId: number;
  locationId: number;
  directory: CapturedResponse;
  catalog: CapturedResponse;
}

export interface WrenchApartAcceptedArchive {
  version: 1;
  source: "wrenchapart";
  day: string;
  runId: string;
  sourceRunId: string;
  startedAt: number;
  acceptedAt: number;
  pages: number;
  uniqueVehicles: number;
  vinYardSha256: string;
  chunks: WrenchApartChunkReceipt[];
}

const scope = new AsyncLocalStorage<CapturedResponse[]>();
export const wrenchApartDigest = (value: Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

export function wrenchApartVinYardDigest(
  vehicles: Iterable<{ vin: string; locationCode: string }>,
) {
  const entries = [...vehicles]
    .sort((a, b) => (a.vin < b.vin ? -1 : a.vin > b.vin ? 1 : 0))
    .map(({ vin, locationCode }) => [vin, locationCode]);
  return wrenchApartDigest(Buffer.from(JSON.stringify(entries)));
}

export function wrenchApartConfiguredDay(
  configured = process.env.WRENCHAPART_CENSUS_DAY,
) {
  const parsed = day.safeParse(configured);
  return parsed.success ? parsed.data : undefined;
}

export function wrenchApartCaptureDay(
  configured = wrenchApartConfiguredDay(),
  date = new Date(),
) {
  return configured === date.toISOString().slice(0, 10)
    ? configured
    : undefined;
}

export function wrenchApartBodyObserver(url: string) {
  const captured = scope.getStore();
  if (!captured) return undefined;

  return (response: Response, bytes: Uint8Array) => {
    if (
      captured.length === 2 ||
      response.url !== url ||
      response.redirected ||
      response.status !== 200 ||
      response.headers.has("content-range") ||
      response.headers.has("link") ||
      bytes.length === 0 ||
      bytes.length > maxBodyBytes
    )
      return;
    captured.push({
      receipt: {
        url,
        status: 200,
        receivedAt: Date.now(),
        contentRange: null,
        link: null,
        bytes: bytes.length,
        sha256: wrenchApartDigest(bytes),
      },
      body: Buffer.from(bytes),
    });
  };
}

export async function captureWrenchApartChunk<
  T extends {
    cursor: { source: string };
    pagesProcessed: number;
    status: string;
  },
>(
  identity: { day: string; runId: string; afterLocationId: number },
  retain: (archive: WrenchApartChunkArchive) => Promise<string>,
  work: () => Promise<T>,
) {
  const captured: CapturedResponse[] = [];
  const value = await scope.run(captured, work);
  const next = WrenchApartCursorSchema.safeParse(value.cursor);
  const [directory, catalog] = captured;
  const origin = "https://api.wrenchapart.com";

  if (
    !next.success ||
    value.status === "failed" ||
    value.pagesProcessed !== 1 ||
    next.data.afterLocationId <= identity.afterLocationId ||
    directory?.receipt.url !== origin + "/locations" ||
    catalog?.receipt.url !==
      origin + "/v1/vehicles?locationId=" + next.data.afterLocationId ||
    new Date(directory.receipt.receivedAt).toISOString().slice(0, 10) !==
      identity.day ||
    new Date(catalog.receipt.receivedAt).toISOString().slice(0, 10) !==
      identity.day
  )
    return { value, receipt: null };

  const locationId = next.data.afterLocationId;
  try {
    const hash = await retain({
      version: 1,
      ...identity,
      locationId,
      directory,
      catalog,
    });
    return {
      value,
      receipt: WrenchApartChunkReceipt.parse({
        day: identity.day,
        afterLocationId: identity.afterLocationId,
        locationId,
        sha256: hash,
      }),
    };
  } catch {
    console.error(
      "Wrench-A-Part archive retention failed. The ordinary crawl continues without a replay receipt.",
    );
    return { value, receipt: null };
  }
}

export function acceptedWrenchApartChunks(
  utcDay: string,
  pages: number,
  chunks: readonly (WrenchApartChunkReceipt | null)[],
) {
  if (pages < 1 || chunks.length !== pages) return null;
  const winning: WrenchApartChunkReceipt[] = [];
  let afterLocationId = 0;

  for (const chunk of chunks) {
    if (
      !chunk ||
      chunk.day !== utcDay ||
      chunk.afterLocationId !== afterLocationId ||
      chunk.locationId <= afterLocationId
    )
      return null;
    winning.push(chunk);
    afterLocationId = chunk.locationId;
  }
  return winning;
}
