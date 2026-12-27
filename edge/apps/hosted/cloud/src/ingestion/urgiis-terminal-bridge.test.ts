import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { IngestionDay } from "./contracts.ts";
import {
  extractTenantTerminalState,
  mergeTenantsIntoMonolithicState,
  packCensusState,
  parsePackedCensusState,
  tenantTerminalCursorKey,
  urgiisFingerprintJson,
  type UrgiisCensusDocument,
  type UrgiisPackedStateInput,
} from "./urgiis-terminal-bridge.ts";

const DAY = Schema.decodeUnknownSync(IngestionDay)("2026-12-27");
const T_MONO = Date.parse("2026-12-26T08:00:00Z");
const T_NEW = Date.parse("2026-12-27T08:00:00Z");

describe("UrgiisTerminalBridge bidirectional split and merge", () => {
  test("urgiisFingerprintJson matches FNV-1a 32-bit with surrogate-pair skipping", () => {
    // ASCII and surrogate-pair strings match src/server/ingestion/urgiis-traversal.ts.
    expect(urgiisFingerprintJson('{"version":1,"tenants":[]}')).toMatch(/^[0-9a-f]{8}$/u);
    const withSurrogate = urgiisFingerprintJson('{"name":"A\uD83D\uDE97B"}');
    const withoutLowSurrogate = urgiisFingerprintJson('{"name":"A\uD83DB"}');
    expect(withSurrogate).toBe(withoutLowSurrogate);
  });

  test("forward cutover extracts a single tenant slice from monolithic state without crawling from scratch", () => {
    const monoDoc: UrgiisCensusDocument = {
      version: 1,
      tenants: [
        { code: "eagle", scope: "eagle-scope-1", acceptedAt: T_MONO, entries: [{ vin: "1EAGLE" }] },
        { code: "fitz", scope: "fitz-scope-1", acceptedAt: T_MONO, entries: [{ vin: "1FITZ" }] },
      ],
    };

    const monoPacked = packCensusState(monoDoc);
    const monoHash = urgiisFingerprintJson(JSON.stringify(monoDoc));

    const extracted = extractTenantTerminalState(
      "eagle",
      DAY,
      "auto-urgiis_eagle-2026-12-27-1",
      { packedState: monoPacked, stateHash: monoHash },
      null,
      "state-1",
    );

    expect(extracted).not.toBeNull();

    if (extracted === null) return;

    expect(extracted.sourceUsed).toBe("monolithic");
    expect(extracted.statePath).toBe(
      "terminal-checkpoint-state/v1/urgiis:eagle/auto-urgiis_eagle-2026-12-27-1/state-1.json.gz",
    );
    expect(tenantTerminalCursorKey("eagle")).toBe("terminal-cursor/v1/urgiis:eagle.json");
    expect(extracted.terminalCursor.checksum).toMatch(/^e1-[0-9a-f]{8}$/u);
    expect(extracted.terminalCursor.stateHash).toBe(extracted.stateHash);

    const parsed = parsePackedCensusState(extracted.packedState, extracted.stateHash);
    expect(parsed).toEqual({
      version: 1,
      tenants: [
        { code: "eagle", scope: "eagle-scope-1", acceptedAt: T_MONO, entries: [{ vin: "1EAGLE" }] },
      ],
    });
  });

  test("full forward-split -> per-tenant update -> rollback-merge round-trip preserves newer tenant state and untouched siblings", () => {
    const monoDoc: UrgiisCensusDocument = {
      version: 1,
      tenants: [
        { code: "fitz", scope: "fitz-s", acceptedAt: T_MONO, entries: [{ vin: "1FITZ-OLD" }] },
        { code: "eagle", scope: "eagle-s", acceptedAt: T_MONO, entries: [{ vin: "1EAGLE-OLD" }] },
        { code: "lambert", scope: "lambert-s", acceptedAt: T_MONO, entries: [{ vin: "1LAMBERT" }] },
      ],
    };

    const monoInput: UrgiisPackedStateInput = {
      packedState: packCensusState(monoDoc),
      stateHash: urgiisFingerprintJson(JSON.stringify(monoDoc)),
    };

    // Simulate autonomous per-tenant crawl advancing eagle, while fitz has an older stale per-tenant snapshot.
    const newerEagleDoc: UrgiisCensusDocument = {
      version: 1,
      tenants: [
        { code: "eagle", scope: "eagle-s", acceptedAt: T_NEW, entries: [{ vin: "1EAGLE-NEW" }] },
      ],
    };

    const olderFitzDoc: UrgiisCensusDocument = {
      version: 1,
      tenants: [
        {
          code: "fitz",
          scope: "fitz-s",
          acceptedAt: T_MONO - 1_000,
          entries: [{ vin: "1FITZ-STALE" }],
        },
      ],
    };

    const perTenant = new Map<"eagle" | "fitz", UrgiisPackedStateInput>([
      ["eagle", { packedState: packCensusState(newerEagleDoc) }],
      ["fitz", { packedState: packCensusState(olderFitzDoc) }],
    ]);

    // Forward extract prefers newer per-tenant for eagle, monolithic for fitz.
    const eaglePick = extractTenantTerminalState(
      "eagle",
      DAY,
      "run-e",
      monoInput,
      perTenant.get("eagle") ?? null,
      "id-e",
    );

    expect(eaglePick?.sourceUsed).toBe("per_tenant");
    expect(eaglePick?.acceptedAt).toBe(T_NEW);

    const fitzPick = extractTenantTerminalState(
      "fitz",
      DAY,
      "run-f",
      monoInput,
      perTenant.get("fitz") ?? null,
      "id-f",
    );

    expect(fitzPick?.sourceUsed).toBe("monolithic");
    expect(fitzPick?.acceptedAt).toBe(T_MONO);

    // Rollback merge keeps newer eagle, monolithic fitz and untouched lambert in canonical tenant order.
    const merged = mergeTenantsIntoMonolithicState(DAY, "rollback-1", monoInput, perTenant, "m1");
    expect(merged).not.toBeNull();

    if (merged === null) return;

    expect(merged.updatedFromPerTenant).toEqual(["eagle"]);
    expect(merged.mergedTenants).toEqual(["eagle", "lambert", "fitz"]);
    expect(merged.cursorRecord.publishedAt).toBe(T_NEW);
    expect(merged.terminalCursor.checksum).toMatch(/^e1-[0-9a-f]{8}$/u);

    const unpacked = parsePackedCensusState(merged.packedState, merged.stateHash);
    expect(unpacked?.tenants.find((t) => t.code === "eagle")?.entries).toEqual([
      { vin: "1EAGLE-NEW" },
    ]);
    expect(unpacked?.tenants.find((t) => t.code === "fitz")?.entries).toEqual([
      { vin: "1FITZ-OLD" },
    ]);
    expect(unpacked?.tenants.find((t) => t.code === "lambert")?.entries).toEqual([
      { vin: "1LAMBERT" },
    ]);
  });

  test("rejects corrupt payloads and mismatched state hashes cleanly", () => {
    const doc: UrgiisCensusDocument = {
      version: 1,
      tenants: [{ code: "eagle", scope: "s", acceptedAt: T_NEW, entries: [] }],
    };

    const packed = packCensusState(doc);

    expect(parsePackedCensusState("gzip:not-valid-gzip")).toBeNull();
    expect(parsePackedCensusState(packed, "deadbeef")).toBeNull();
    expect(
      extractTenantTerminalState("eagle", DAY, "r", { packedState: packed, stateHash: "deadbeef" }),
    ).toBeNull();
  });
});
