import type { CanonicalVehicle } from "./types";
import { z } from "zod";
export const ChesterfieldChunkReceipt = z
  .object({
    day: z.string().date(),
    chunkId: z.string().uuid(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type ChesterfieldChunkReceipt = z.infer<typeof ChesterfieldChunkReceipt>;

export type ChesterfieldAcceptedSnapshot = {
  version: 1;
  pagesProcessed: number;
  winners: (ChesterfieldChunkReceipt | null)[];
  ordinary: {
    source: "chesterfield";
    status: "accepted";
    legacyRunId: string;
    acceptedAt: number;
    vehicles: CanonicalVehicle[];
    observedVins: string[];
    recordsProcessed: number;
    recordsRejected: number;
    duplicateVehicles: number;
  };
};
