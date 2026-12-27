import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import {
  computeKernelSpendUsd,
  mergeAutorecyclerOrgGeoRecords,
  mergeKernelLedgerEntries,
  mergeWeberbrothersEntries,
  parseExistingKernelLedgerStrict,
  parseExistingWeberCacheStrict,
} from "./sync-stage2a-r2-state";
import {
  weberbrothersFixtureDetail,
  weberbrothersFixturePost,
} from "../src/server/ingestion/weberbrothers-test-fixtures";
import { parseWeberbrothersDetail } from "../src/server/ingestion/weberbrothers-parser";

describe("sync-stage2a-r2-state idempotency and count comparison", () => {
  test("mergeAutorecyclerOrgGeoRecords is idempotent and reports exact added/updated counts", () => {
    const orgA = {
      orgLookup: "100__LOOKUP__100x1",
      lat: 39.7,
      lng: -86.1,
      locationName: "Yard A",
      locationCity: "Indianapolis",
      state: "Indiana",
      stateAbbr: "IN",
    };
    const orgB = {
      orgLookup: "200__LOOKUP__200x2",
      lat: 35.2,
      lng: -80.8,
      locationName: "Yard B",
      locationCity: "Charlotte",
      state: "North Carolina",
      stateAbbr: "NC",
    };

    const first = mergeAutorecyclerOrgGeoRecords([orgA], [orgA, orgB]);
    expect(first.existingCount).toBe(1);
    expect(first.incomingCount).toBe(2);
    expect(first.mergedCount).toBe(2);
    expect(first.addedCount).toBe(1);
    expect(first.updatedCount).toBe(0);
    expect(first.unchanged).toBe(false);

    // Second pass is strictly idempotent with 0 diffs.
    const second = mergeAutorecyclerOrgGeoRecords(first.merged, [orgA, orgB]);
    expect(second.merged).toEqual(first.merged);
    expect(second.addedCount).toBe(0);
    expect(second.updatedCount).toBe(0);
    expect(second.unchanged).toBe(true);
  });

  test("mergeKernelLedgerEntries merges by id without losing R2 entries, is idempotent, and computes USD", () => {
    const t0 = Date.parse("2026-12-27T00:00:00Z");
    const r2Only = {
      id: "r2-only",
      source: "six03",
      mode: "headless" as const,
      startedAt: t0,
      endedAt: t0 + 60_000,
    };
    const openRow = {
      id: "closing-row",
      source: "six03",
      mode: "headless" as const,
      startedAt: t0 + 120_000,
      endedAt: null,
    };
    const closedRow = {
      ...openRow,
      endedAt: t0 + 180_000,
    };
    const newRow = {
      id: "turso-new",
      source: "six03",
      mode: "headless" as const,
      startedAt: t0 + 240_000,
      endedAt: t0 + 300_000,
    };

    const first = mergeKernelLedgerEntries([r2Only, openRow], [closedRow, newRow]);
    expect(first.existingCount).toBe(2);
    expect(first.incomingCount).toBe(2);
    expect(first.mergedCount).toBe(3);
    expect(first.addedCount).toBe(1);
    expect(first.updatedCount).toBe(1);
    expect(first.unchanged).toBe(false);
    expect(computeKernelSpendUsd(first.merged, t0 + 400_000)).toBeCloseTo(
      (180 * 0.06) / 3600,
      8,
    );

    const second = mergeKernelLedgerEntries(first.merged, [closedRow, newRow]);
    expect(second.merged).toEqual(first.merged);
    expect(second.unchanged).toBe(true);
    expect(second.addedCount).toBe(0);
    expect(second.updatedCount).toBe(0);
  });

  test("mergeWeberbrothersEntries prunes expired entries, keeps fresher TTL, and is idempotent", () => {
    const nowMs = Date.parse("2026-12-27T00:00:00Z");
    const post = weberbrothersFixturePost;
    const record = parseWeberbrothersDetail(
      weberbrothersFixtureDetail(post, { vin: "5N1AZ3BS4SC111900" }),
      post,
    );

    const first = mergeWeberbrothersEntries(
      {
        old: { expiresAt: nowMs - 1, record },
        [post.nativePostId]: { expiresAt: nowMs + 10_000, record },
      },
      {
        [post.nativePostId]: { expiresAt: nowMs + 90_000, record },
        "9999": { expiresAt: nowMs + 60_000, record },
      },
      nowMs,
    );
    expect(first.existingCount).toBe(1);
    expect(first.incomingCount).toBe(2);
    expect(first.mergedCount).toBe(2);
    expect(first.addedCount).toBe(1);
    expect(first.updatedCount).toBe(1);
    expect(first.unchanged).toBe(false);
    expect(first.merged[post.nativePostId]?.expiresAt).toBe(nowMs + 90_000);

    const second = mergeWeberbrothersEntries(
      first.merged,
      {
        [post.nativePostId]: { expiresAt: nowMs + 90_000, record },
        "9999": { expiresAt: nowMs + 60_000, record },
      },
      nowMs,
    );
    expect(second.merged).toEqual(first.merged);
    expect(second.unchanged).toBe(true);
  });

  test("strict parsers refuse to overwrite corrupt R2 Kernel ledgers or Weber Brothers caches", () => {
    expect(() =>
      parseExistingKernelLedgerStrict("{bad-json", "six03", "2026-12"),
    ).toThrow("Refusing to overwrite corrupt Kernel ledger");
    expect(() =>
      parseExistingKernelLedgerStrict(
        JSON.stringify({
          version: 1,
          source: "allied",
          month: "2026-12",
          entries: [],
        }),
        "six03",
        "2026-12",
      ),
    ).toThrow("Refusing to overwrite invalid Kernel ledger");

    expect(() =>
      parseExistingWeberCacheStrict(new TextEncoder().encode("not-gzip")),
    ).toThrow("Refusing to overwrite corrupt Weber Brothers detail cache");
    expect(() =>
      parseExistingWeberCacheStrict(
        new Uint8Array(gzipSync(Buffer.from(JSON.stringify({ bogus: 1 })))),
      ),
    ).toThrow("Refusing to overwrite invalid Weber Brothers detail cache");
  });
});
