import {
  IngestionSource,
  registerSource,
  type JsonValue,
  type RegisteredSource,
  type SourceDefinition,
} from "./public.ts";

export type SourceRegistryEntry =
  | { readonly mode: "legacy" }
  | { readonly mode: "engine"; readonly definition: RegisteredSource };

export type CrawlerRegistryMap = Readonly<Record<IngestionSource, SourceRegistryEntry>>;

function buildLegacyRegistry(): CrawlerRegistryMap {
  const entries = new Map<IngestionSource, SourceRegistryEntry>();

  for (const source of IngestionSource.literals) {
    entries.set(source, { mode: "legacy" });
  }

  // SAFETY: every literal from IngestionSource.literals is populated in `entries`.
  return Object.fromEntries(entries) as CrawlerRegistryMap;
}

/**
 * Default live registry for PR 1B: zero live sources flip to the unified engine
 * yet. Flipping a source onto (or rolling back off) the engine is a one-line
 * entry change here.
 */
export const CRAWLER_REGISTRY: CrawlerRegistryMap = buildLegacyRegistry();

export const CrawlerRegistry = {
  createDefault(): CrawlerRegistryMap {
    return buildLegacyRegistry();
  },

  withEngineSource<TRow, TState extends JsonValue | undefined>(
    registry: CrawlerRegistryMap,
    definition: SourceDefinition<TRow, TState>,
  ): CrawlerRegistryMap {
    return {
      ...registry,
      [definition.source]: {
        mode: "engine",
        definition: registerSource(definition),
      },
    };
  },

  withLegacySource(registry: CrawlerRegistryMap, source: IngestionSource): CrawlerRegistryMap {
    return {
      ...registry,
      [source]: { mode: "legacy" },
    };
  },

  isEngineEnabled(registry: CrawlerRegistryMap, source: IngestionSource): boolean {
    return registry[source].mode === "engine";
  },

  getEngineSource(registry: CrawlerRegistryMap, source: IngestionSource): RegisteredSource | null {
    const entry = registry[source];

    return entry.mode === "engine" ? entry.definition : null;
  },

  engineSources(registry: CrawlerRegistryMap): readonly IngestionSource[] {
    const enabled: IngestionSource[] = [];

    for (const source of IngestionSource.literals) {
      if (registry[source].mode === "engine") {
        enabled.push(source);
      }
    }

    return enabled;
  },
} as const;
