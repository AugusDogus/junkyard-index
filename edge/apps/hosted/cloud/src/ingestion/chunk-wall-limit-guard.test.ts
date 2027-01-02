import { describe, expect, test } from "bun:test";
import { ENGINE_LIMITS } from "@junkyard-index/crawlers/engine/limits";
import {
  CONTAINER_CHUNK_CHECKPOINT_RESERVE_MS,
  CONTAINER_CHUNK_TIMEOUT_MS,
  CONTAINER_CHUNK_WALL_LIMIT_MS,
} from "@junkyard-index/inventory/chunk-limits";
import { CONTAINER_CHUNK_TIMEOUT_MS as WORKER_CONTAINER_CHUNK_TIMEOUT_MS } from "../ingestion-worker.ts";
import { UNIFIED_ENGINE_LIVE_SOURCES, getUnifiedEngineSource } from "./engine-runner.ts";
import { KernelPendingChunk } from "./kernel-pending-chunk.ts";

describe("edge chunk wall-limit CI guard", () => {
  test("worker timeout, unified engine chunk budget, and pending-chunk ledger derive from the shared constants", () => {
    expect(WORKER_CONTAINER_CHUNK_TIMEOUT_MS).toBe(CONTAINER_CHUNK_TIMEOUT_MS);
    expect(CONTAINER_CHUNK_TIMEOUT_MS).toBe(240_000);
    expect(CONTAINER_CHUNK_CHECKPOINT_RESERVE_MS).toBeGreaterThanOrEqual(60_000);
    expect(CONTAINER_CHUNK_WALL_LIMIT_MS).toBe(
      CONTAINER_CHUNK_TIMEOUT_MS - CONTAINER_CHUNK_CHECKPOINT_RESERVE_MS,
    );
    expect(CONTAINER_CHUNK_WALL_LIMIT_MS).toBeLessThan(CONTAINER_CHUNK_TIMEOUT_MS);
    expect(ENGINE_LIMITS.chunkWorkBudgetMs).toBe(CONTAINER_CHUNK_WALL_LIMIT_MS);
    expect(ENGINE_LIMITS.chunkWorkBudgetMs).toBeLessThan(WORKER_CONTAINER_CHUNK_TIMEOUT_MS);

    const pending = KernelPendingChunk.begin("upullrparts", "run-guard", 1_000);
    expect((pending.endedAt ?? 0) - pending.startedAt).toBe(CONTAINER_CHUNK_TIMEOUT_MS);
  });

  test("every unified engine live source stays strictly within CONTAINER_CHUNK_WALL_LIMIT_MS", () => {
    expect(UNIFIED_ENGINE_LIVE_SOURCES.length).toBeGreaterThan(0);

    for (const source of UNIFIED_ENGINE_LIVE_SOURCES) {
      const registered = getUnifiedEngineSource(source);
      expect(registered, `Missing registered engine source for ${source}`).not.toBeNull();
      expect(ENGINE_LIMITS.chunkWorkBudgetMs).toBeLessThanOrEqual(CONTAINER_CHUNK_WALL_LIMIT_MS);
      expect(ENGINE_LIMITS.chunkWorkBudgetMs).toBeLessThan(CONTAINER_CHUNK_TIMEOUT_MS);
    }
  });
});
