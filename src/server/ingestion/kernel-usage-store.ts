import { AsyncLocalStorage } from "node:async_hooks";
import { Data } from "effect";

export type KernelUsageBrowserMode = "headless" | "headful";

export const METERED_KERNEL_SOURCE_IDS = [
  "upullrparts",
  "six03",
  "citymotors",
  "allied",
  "urgiis",
] as const;

export const METERED_KERNEL_SOURCES: ReadonlySet<string> = new Set(
  METERED_KERNEL_SOURCE_IDS,
);

export interface KernelUsageEntry {
  readonly id: string;
  readonly source: string;
  readonly mode: KernelUsageBrowserMode;
  readonly startedAt: number;
  readonly endedAt: number | null;
}

/**
 * The Worker's row for a chunk over URG's yards behind a Cloudflare check
 * (`kernel-pending-chunk.ts` in edge), written before the chunk and emptied when
 * its reply arrives. A chunk's own rows travel in that reply, so when it is lost
 * this row is what remains: it counts as spend, and enough of them stop the
 * yards for the day.
 */
export const KernelPendingChunk = {
  isLost: ({ id, startedAt, endedAt }: KernelUsageEntry) =>
    id.startsWith("kernel-yards:chunk:") &&
    (endedAt === null || endedAt > startedAt),
} as const;

/** One yard's reads in one chunk. The Worker adds them up in the run's
 * diagnostics (`YardRead` in edge's contracts). */
export interface KernelYardRead {
  readonly host: string;
  /** Null: it was already open from an earlier chunk. */
  readonly opened: boolean | null;
  readonly opens: number;
  readonly pages: number;
  readonly seconds: number;
  readonly usd: number;
}

export interface KernelUsageStore {
  listSince(
    source: string,
    fromMs: number,
  ): Promise<readonly KernelUsageEntry[]>;
  recordStart(entry: Omit<KernelUsageEntry, "endedAt">): Promise<void>;
  recordEnd(id: string, endedAt: number): Promise<void>;
  /** Kept for the chunk's reply, where the store supports it. */
  recordYardRead?(read: KernelYardRead): void;
}

/** The Kernel spend ledger could not be read or validated, so Kernel browser
 * allocation failed closed without assuming $0 spent or overwriting state. */
export class KernelLedgerUnreadable extends Data.TaggedError(
  "KernelLedgerUnreadable",
)<{
  readonly source: string;
  readonly reason: string;
  readonly cause?: unknown;
}> {
  override get message() {
    return `Kernel usage ledger (kernel_browser_usage) for ${this.source} is unreadable (${this.reason}), so no Kernel browser was opened and the stored ledger was not modified. Prior inventory is preserved; retry once the ledger store is readable.`;
  }
}

/** A store for one chunk, whose records travel in the chunk's reply. */
export interface RecordingKernelUsageStore extends KernelUsageStore {
  recordedEntries(): KernelUsageEntry[];
  recordedYardReads(): readonly KernelYardRead[];
}

const activeUsageStore = new AsyncLocalStorage<KernelUsageStore>();

export const KernelUsageStoreContext = {
  current(): KernelUsageStore | undefined {
    return activeUsageStore.getStore();
  },
  withStore<A>(store: KernelUsageStore, run: () => Promise<A>): Promise<A> {
    return activeUsageStore.run(store, run);
  },
  unreadable(reason: string): RecordingKernelUsageStore {
    return {
      async listSince(source) {
        throw new KernelLedgerUnreadable({ source, reason });
      },
      async recordStart(entry) {
        throw new KernelLedgerUnreadable({ source: entry.source, reason });
      },
      async recordEnd() {
        throw new KernelLedgerUnreadable({ source: "kernel", reason });
      },
      recordedEntries() {
        return [];
      },
      recordedYardReads() {
        return [];
      },
    };
  },
  inMemory(
    initialEntries: readonly KernelUsageEntry[] = [],
  ): RecordingKernelUsageStore {
    const byId = new Map<string, KernelUsageEntry>(
      initialEntries.map((entry) => [entry.id, entry]),
    );
    const recordedIds = new Set<string>();
    const yardReads: KernelYardRead[] = [];
    return {
      recordYardRead(read) {
        yardReads.push(read);
      },
      recordedYardReads() {
        return yardReads;
      },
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
