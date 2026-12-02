import { z } from "zod";
import {
  PULLNSAVE_INVENTORY_PAGE_URL,
  PULLNSAVE_ORIGIN,
} from "./pullnsave-config";

export const PULLNSAVE_SEARCH_URL = PULLNSAVE_ORIGIN + "/v1/Vehicles/Search";
export const PULLNSAVE_BODY_LIMIT = 2 * 1024 * 1024;
export const PULLNSAVE_CHUNK_BYTES = 4 * 1024 * 1024;
export const PULLNSAVE_ARCHIVE_LIMIT = 16 * 1024 * 1024;

const epoch = z.number().int().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const NativeResponse = z.object({
  url: z.enum([PULLNSAVE_INVENTORY_PAGE_URL, PULLNSAVE_SEARCH_URL]),
  method: z.enum(["GET", "POST"]),
  requestBody: z.string().max(100).nullable(),
  status: z.literal(200),
  sentAt: epoch,
  receivedAt: epoch,
  finishedAt: epoch,
  sha256: digest,
  bytes: z.number().int().min(1).max(PULLNSAVE_BODY_LIMIT),
  body: z.string().max(Math.ceil(PULLNSAVE_BODY_LIMIT / 3) * 4),
});

export const PullNSaveChunk = z.object({
  page: z.number().int().min(1).max(1000),
  status: z.enum(["paused", "complete"]),
  responses: z.array(NativeResponse).min(2).max(11),
});
export type PullNSaveChunk = z.infer<typeof PullNSaveChunk>;
