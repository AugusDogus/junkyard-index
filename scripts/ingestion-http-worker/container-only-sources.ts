import type { IngestionSource } from "../../src/lib/ingestion-source";

/**
 * Sources that must remain on IngestionContainer because they use remote CDP
 * browsers (`playwright-core`), raw sockets (`node:net`), `curl` subprocesses
 * (`node:child_process`), per-request residential HTTP proxy egress via Bun
 * `fetch(url, { proxy })`, or return >4,000 vehicles in a single chunk
 * requiring stateful `batchContinuation` slices. Every other ingestion source
 * runs inside the pure-HTTP Cloudflare Worker (`IngestionHttpRunner`) with zero
 * container memory/disk/vCPU billing.
 */
export const CONTAINER_ONLY_SOURCES: ReadonlySet<IngestionSource> =
  new Set<IngestionSource>([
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
    "michigantruck",
    "aviation",
    "calton",
    "central",
    "jimsimport",
    "scotts",
    "chaz",
    "vinplus",
    "joliet",
    "littleton",
    "pickers",
    "pipes",
    "uwrench",
    "harrys",
  ]);
