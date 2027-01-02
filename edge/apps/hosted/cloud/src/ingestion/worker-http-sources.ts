import type { IngestionSource } from "@junkyard-index/inventory/source";

/**
 * Sources that require IngestionContainer (remote CDP browsers via
 * `playwright-core`, raw sockets via `node:net`, `curl` subprocesses via
 * `node:child_process`, per-request residential HTTP proxy egress via Bun
 * `fetch(url, { proxy })`, or >4,000-vehicle single-chunk responses requiring
 * stateful `batchContinuation` slices). Every other source runs inside the
 * pure-HTTP Cloudflare Worker (`IngestionHttpRunner`) with zero container
 * memory, disk, or vCPU billing.
 */
const CONTAINER_ONLY_SOURCES: ReadonlySet<IngestionSource> = new Set<IngestionSource>([
  "hollanderstores",
  "row52",
  "pyp",
  "pullapart",
  "pullnsave",
  "autorecycler",
  "gopullit",
  "urgiis",
  "vanderhaags",
  "upullrparts",
  "upullitdavie",
  "allied",
  "northwest",
  "six03",
  "citymotors",
  "bigd",
  "ddauto",
  "michigantruck",
  "aviation",
  "calton",
  "central",
  "jimsimport",
  "scotts",
  "chaz",
  "vinplus",
  "alsauto",
  "joliet",
  "littleton",
  "pickers",
  "pipes",
  "uwrench",
]);

export function isWorkerHttpSource(source: IngestionSource): boolean {
  return !CONTAINER_ONLY_SOURCES.has(source);
}
