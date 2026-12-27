import { IngestionSource } from "./public.ts";

export type SourceExecutionMode = "legacy" | "engine";

export type CrawlerRegistryMap = Readonly<Record<IngestionSource, SourceExecutionMode>>;

/**
 * Default live registry for PR 1B: zero live sources flip to the unified engine
 * yet. Flipping a source onto (or rolling back off) the engine is a one-line
 * entry change here.
 */
// SAFETY: every literal from IngestionSource.literals is populated below.
export const CRAWLER_REGISTRY: CrawlerRegistryMap = Object.fromEntries(
  IngestionSource.literals.map((source): readonly [IngestionSource, SourceExecutionMode] => [
    source,
    "legacy",
  ]),
) as CrawlerRegistryMap;
