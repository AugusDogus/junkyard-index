import type { Effect } from "effect";
import { HEAVYTRUCKPARTS_SHARED_BACKEND } from "@junkyard-index/inventory/shared-upstream-servers";
import {
  providerHostSlot,
  withProviderHostSlot,
  type ProviderHostStore,
} from "./provider-host-slot";

export type HeavyTruckPartsHostStore = ProviderHostStore;
/** Measured end-to-start gap across HeavyTruckParts sources (14/14 HTTP 200 on 2026-12-31). */
export const HEAVYTRUCKPARTS_REQUEST_GAP_MS = 1_500;
export const heavyTruckPartsHostPolicy = {
  key: HEAVYTRUCKPARTS_SHARED_BACKEND.host,
  label: "HTP",
  leaseMs: 90_000,
  requestMs: 65_000,
  waitMs: 300_000,
  pollMs: HEAVYTRUCKPARTS_REQUEST_GAP_MS,
  gapMs: 0,
} as const;

/** The caller holds the lease through its completed 1.5-second gap. FIFO
 * acquisition prevents a just-released source from overtaking queued sources. */
export function withHeavyTruckPartsHostSlot<A, E, R>(
  store: HeavyTruckPartsHostStore,
  request: Effect.Effect<A, E, R>,
) {
  return withProviderHostSlot(heavyTruckPartsHostPolicy, store, request);
}
export function heavyTruckPartsHostSlot<A, E, R>(
  request: Effect.Effect<A, E, R>,
) {
  return providerHostSlot(heavyTruckPartsHostPolicy, request);
}
