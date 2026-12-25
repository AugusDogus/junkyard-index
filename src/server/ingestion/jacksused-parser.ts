import { z } from "zod";
import {
  JACKSUSED_EXPECTED_YARD_ID,
  JACKSUSED_PAGE_SIZE,
  jacksusedListingUrl,
} from "./jacksused-yard-metadata";

export const JacksusedRecordSchema = z
  .object({
    id: z.string().uuid(),
    url: z.string().url(),
    stockNumber: z.string().max(80).nullable(),
    vin: z.string().max(80).nullable(),
    year: z.number().int().nullable(),
    make: z.string().max(120).nullable(),
    model: z.string().max(160).nullable(),
    color: z.string().max(80).nullable(),
    engine: z.string().max(120).nullable(),
    transmission: z.string().max(120).nullable(),
    row: z.string().max(80).nullable(),
    availableDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  })
  .strict();

export type JacksusedRecord = z.infer<typeof JacksusedRecordSchema>;

export interface JacksusedCatalogPage {
  readonly page: number;
  readonly total: number;
  readonly records: JacksusedRecord[];
}

const RawYardSchema = z
  .object({
    id: z.number().int(),
    name: z.string().optional().nullable(),
  })
  .passthrough();

const RawLocationSchema = z
  .object({
    location_display: z.string().optional().nullable(),
    slot_code: z.string().optional().nullable(),
    row: z.union([z.string(), z.number()]).optional().nullable(),
  })
  .passthrough();

const RawVehicleSchema = z
  .object({
    id: z.string().min(1),
    stock_number: z.string().optional().nullable(),
    vin: z.string().optional().nullable(),
    year: z.union([z.number(), z.string()]).optional().nullable(),
    make: z.string().optional().nullable(),
    model: z.string().optional().nullable(),
    color: z.string().optional().nullable(),
    engine_size: z.string().optional().nullable(),
    transmission: z.string().optional().nullable(),
    location_display: z.string().optional().nullable(),
    location: RawLocationSchema.optional().nullable(),
    current_yard: RawYardSchema.optional().nullable(),
    date_received: z.string().optional().nullable(),
  })
  .passthrough();

const ApiEnvelopeSchema = z.object({
  count: z.number().int().min(1),
  next: z.string().nullable(),
  previous: z.string().nullable(),
  results: z.array(RawVehicleSchema),
});

function trimOrNull(value: string | number | null | undefined, maxLen: number): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen).trim() : trimmed;
}

function parseYear(raw: number | string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const parsed = typeof raw === "number" ? raw : Number(raw.trim());
  return Number.isInteger(parsed) ? parsed : null;
}

function parseAvailableDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:T|$)/.exec(raw.trim());
  if (!match?.[1]) return null;
  const parsed = Date.parse(`${match[1]}T00:00:00Z`);
  return Number.isFinite(parsed) ? match[1] : null;
}

export function parseJacksusedPage(
  rawJson: string,
  page: number,
): JacksusedCatalogPage {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch (cause) {
    throw new Error(
      `Jack's Used Auto Parts page ${page} returned invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const envelope = ApiEnvelopeSchema.parse(decoded);
  const total = envelope.count;
  const totalPages = Math.ceil(total / JACKSUSED_PAGE_SIZE);

  if (page > totalPages) {
    throw new Error(
      `Jack's Used Auto Parts page ${page} exceeds totalPages ${totalPages} for count ${total}`,
    );
  }

  const expectedCount =
    page < totalPages
      ? JACKSUSED_PAGE_SIZE
      : total - (totalPages - 1) * JACKSUSED_PAGE_SIZE;

  if (envelope.results.length !== expectedCount) {
    throw new Error(
      `Jack's Used Auto Parts page ${page} returned ${envelope.results.length} vehicles; expected ${expectedCount} (count=${total})`,
    );
  }

  const expectedHasNext = page < totalPages;
  if (expectedHasNext && !envelope.next) {
    throw new Error(
      `Jack's Used Auto Parts page ${page} omitted next link despite remaining pages (${page}/${totalPages})`,
    );
  }
  if (!expectedHasNext && envelope.next !== null) {
    throw new Error(
      `Jack's Used Auto Parts final page ${page}/${totalPages} unexpectedly included a next link`,
    );
  }

  const seenIds = new Set<string>();
  const records: JacksusedRecord[] = [];

  for (const item of envelope.results) {
    if (
      item.current_yard &&
      item.current_yard.id !== JACKSUSED_EXPECTED_YARD_ID
    ) {
      throw new Error(
        `Jack's Used Auto Parts vehicle ${item.id} reported unexpected yard id ${item.current_yard.id} (${item.current_yard.name ?? "unknown"}); refuse cross-yard misattribution`,
      );
    }

    const id = item.id.trim().toLowerCase();
    const url = jacksusedListingUrl(id);
    if (!url) {
      throw new Error(
        `Jack's Used Auto Parts vehicle id is not a valid UUID: ${item.id}`,
      );
    }
    if (seenIds.has(id)) {
      throw new Error(
        `Jack's Used Auto Parts page ${page} repeated vehicle id ${id}`,
      );
    }
    seenIds.add(id);

    const row =
      trimOrNull(item.location_display, 80) ??
      trimOrNull(item.location?.location_display, 80) ??
      trimOrNull(item.location?.slot_code, 80) ??
      trimOrNull(item.location?.row, 80);

    records.push(
      JacksusedRecordSchema.parse({
        id,
        url,
        stockNumber: trimOrNull(item.stock_number, 80),
        vin: trimOrNull(item.vin, 80),
        year: parseYear(item.year),
        make: trimOrNull(item.make, 120),
        model: trimOrNull(item.model, 160),
        color: trimOrNull(item.color, 80),
        engine: trimOrNull(item.engine_size, 120),
        transmission: trimOrNull(item.transmission, 120),
        row,
        availableDate: parseAvailableDate(item.date_received),
      }),
    );
  }

  return {
    page,
    total,
    records,
  };
}
