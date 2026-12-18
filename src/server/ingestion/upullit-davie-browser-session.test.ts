import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit } from "effect";
import { BrowserSessionError } from "./errors";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { fetchUpullitDaviePageFromEvaluator } from "./upullit-davie-browser-session";

function samplePage(page: number) {
  return {
    vehicles: [
      {
        id: `v-${page}`,
        stockNumber: `S${page}`,
        vin: `1HGCM82633A00${String(page).padStart(4, "0")}`,
        year: 2012,
        make: "HONDA",
        model: "ACCORD",
        trim: null,
        color: null,
        engine: null,
        transmission: null,
        dateArrived: "2026-12-18T00:00:00.000Z",
        row: "1",
        space: null,
        imageUrl: null,
      },
    ],
    totalCount: 120,
    page,
    pageSize: 12,
    totalPages: 10,
  };
}

describe("U Pull It Davie browser page fetch", () => {
  test("passes bounded 5-attempt exponential retry config and decodes valid page", async () => {
    let seenParams:
      | {
          requestedPage: number;
          timeoutMs: number;
          maxAttempts: number;
          baseDelayMs: number;
          maxInPlaceDelayMs: number;
        }
      | undefined;
    const page = await Effect.runPromise(
      fetchUpullitDaviePageFromEvaluator(56, async (params) => {
        seenParams = params;
        return { ok: true, body: samplePage(56) };
      }),
    );
    expect(page.page).toBe(56);
    expect(seenParams).toEqual({
      requestedPage: 56,
      timeoutMs: 30_000,
      maxAttempts: 5,
      baseDelayMs: 1_000,
      maxInPlaceDelayMs: 15_000,
    });
  });

  test("defers exhausted HTTP 500 as ProviderRefusedDeferred so checkpoints are preserved", async () => {
    const exit = await Effect.runPromiseExit(
      fetchUpullitDaviePageFromEvaluator(56, async () => ({
        ok: false,
        status: 500,
        retryAfter: null,
      })),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    const failure = Cause.squash(exit.cause);
    expect(failure).toBeInstanceOf(ProviderRefusedDeferred);
    const deferral = ProviderChunkClock.deferralOf(failure);
    expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
    expect(ProviderChunkClock.cooldownOf(deferral!)).toEqual({
      delayMs: 5 * 60_000,
      doubling: true,
      limitMs: 30 * 60_000,
      retryAfterMs: 0,
    });
  });

  test("defers HTTP 429 and preserves Retry-After in deferral cooldown", async () => {
    const exit = await Effect.runPromiseExit(
      fetchUpullitDaviePageFromEvaluator(8, async () => ({
        ok: false,
        status: 429,
        retryAfter: "600",
      })),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    const failure = Cause.squash(exit.cause);
    expect(failure).toBeInstanceOf(ProviderRefusedDeferred);
    const deferral = ProviderChunkClock.deferralOf(failure);
    expect(ProviderChunkClock.cooldownOf(deferral!)?.retryAfterMs).toBe(
      600_000,
    );
  });

  test("keeps HTTP 403 and invalid JSON as immediate BrowserSessionError failures", async () => {
    const exit403 = await Effect.runPromiseExit(
      fetchUpullitDaviePageFromEvaluator(1, async () => ({
        ok: false,
        status: 403,
        retryAfter: null,
      })),
    );
    expect(Exit.isFailure(exit403)).toBe(true);
    if (Exit.isFailure(exit403)) {
      const failure = Cause.squash(exit403.cause);
      expect(failure).toBeInstanceOf(BrowserSessionError);
      expect(ProviderChunkClock.deferralOf(failure)).toBeNull();
      expect((failure as Error).message).toContain("HTTP 403");
    }

    const exitBadJson = await Effect.runPromiseExit(
      fetchUpullitDaviePageFromEvaluator(1, async () => ({
        ok: true,
        body: { wrong: true },
      })),
    );
    expect(Exit.isFailure(exitBadJson)).toBe(true);
    if (Exit.isFailure(exitBadJson)) {
      const failure = Cause.squash(exitBadJson.cause);
      expect(failure).toBeInstanceOf(BrowserSessionError);
      expect((failure as Error).message).toContain("invalid JSON");
    }
  });
});
