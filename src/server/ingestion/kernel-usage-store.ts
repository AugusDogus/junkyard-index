import { AsyncLocalStorage } from "node:async_hooks";

export type KernelUsageBrowserMode = "headless" | "headful";

export interface KernelUsageEntry {
  readonly id: string;
  readonly source: string;
  readonly mode: KernelUsageBrowserMode;
  readonly startedAt: number;
  readonly endedAt: number | null;
}

export interface KernelUsageStore {
  listSince(
    source: string,
    fromMs: number,
  ): Promise<readonly KernelUsageEntry[]>;
  recordStart(entry: Omit<KernelUsageEntry, "endedAt">): Promise<void>;
  recordEnd(id: string, endedAt: number): Promise<void>;
}

const activeUsageStore = new AsyncLocalStorage<KernelUsageStore>();

export const KernelUsageStoreContext = {
  current(): KernelUsageStore | undefined {
    return activeUsageStore.getStore();
  },
  withStore<A>(store: KernelUsageStore, run: () => Promise<A>): Promise<A> {
    return activeUsageStore.run(store, run);
  },
  inMemory(
    initialEntries: readonly KernelUsageEntry[] = [],
  ): KernelUsageStore & { recordedEntries(): KernelUsageEntry[] } {
    const byId = new Map<string, KernelUsageEntry>(
      initialEntries.map((entry) => [entry.id, entry]),
    );
    const recordedIds = new Set<string>();
    return {
      async listSince(source, fromMs) {
        const result: KernelUsageEntry[] = [];
        for (const entry of byId.values()) {
          if (entry.source === source && entry.startedAt >= fromMs) {
            result.push(entry);
          }
        }
        return result;
      },
      async recordStart(entry) {
        const full: KernelUsageEntry = { ...entry, endedAt: null };
        byId.set(entry.id, full);
        recordedIds.add(entry.id);
      },
      async recordEnd(id, endedAt) {
        const existing = byId.get(id);
        if (existing) {
          byId.set(id, { ...existing, endedAt });
          recordedIds.add(id);
        }
      },
      recordedEntries() {
        const out: KernelUsageEntry[] = [];
        for (const id of recordedIds) {
          const entry = byId.get(id);
          if (entry) out.push(entry);
        }
        return out;
      },
    };
  },
} as const;
