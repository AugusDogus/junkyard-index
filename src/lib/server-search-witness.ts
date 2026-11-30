import type { Requester } from "@algolia/client-common";
import type { SearchKeyGrant } from "./search-key-grant";

// The Node instrumentation and SSR renderer can be separate bundles in one process.
export interface ServerSearchWitness {
  scope<T>(grant: SearchKeyGrant, search: () => T): T;
  attach(requester: Requester): void;
}
export const witnessSlot = Symbol.for("junkyard-index.server-search-witness");
const runtime: typeof globalThis & { [witnessSlot]?: ServerSearchWitness } =
  globalThis;
export function serverSearchWitness() {
  return typeof window === "undefined" ? runtime[witnessSlot] : undefined;
}
export function installServerSearchWitness(value: ServerSearchWitness) {
  runtime[witnessSlot] = value;
}
