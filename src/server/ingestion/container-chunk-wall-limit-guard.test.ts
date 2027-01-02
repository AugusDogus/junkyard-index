import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  CONTAINER_CHUNK_CHECKPOINT_RESERVE_MS,
  CONTAINER_CHUNK_TIMEOUT_MS,
  CONTAINER_CHUNK_WALL_LIMIT_MS,
} from "@junkyard-index/inventory/chunk-limits";
import { Duration } from "effect";
import { CONTAINER_ONLY_SOURCES } from "../../../scripts/ingestion-http-worker/container-only-sources";
import { ALLIED_PAGE_WORK_BUDGET_MS } from "./allied-connector";
import { BYOT_CHUNK_WORK_MS } from "./byot-connector";
import { CITYMOTORS_CHUNK_DEADLINE_MS } from "./citymotors-connector";
import { HOLLANDERSTORES_CHUNK_WALL_LIMIT } from "./hollanderstores-connector";
import {
  KERNEL_SESSION_TIMEOUT_SECONDS,
  KERNEL_SOURCES,
  KernelSessions,
} from "./kernel-sessions";
import { KERNEL_MAX_BROWSER_MS } from "./kernel-usage";
import { MIDWAY_CHUNK_SOFT_MS } from "./midway-connector";
import { PICKAPARTVA_SEARCH_CHUNK_SOFT_MS } from "./pickapartva-connector";
import { PROVIDER_CHUNK_WALL_LIMIT } from "./provider-chunk-clock";
import { UPULLIT_DAVIE_PAGE_WORK_BUDGET_MS } from "./upullit-davie-connector";
import { UPULLRPARTS_CHUNK_WORK_LIMIT } from "./upullrparts-connector";
import {
  URGIIS_LAST_PAGE_END_MS,
  URGIIS_PAGE_END_HEADROOM_MS,
} from "./urgiis-run";

const INGESTION_DIR = import.meta.dir;

const KNOWN_DURATION_CONSTANTS_MS: Readonly<Record<string, number>> = {
  PROVIDER_CHUNK_WALL_LIMIT: Duration.toMillis(PROVIDER_CHUNK_WALL_LIMIT),
  CONTAINER_CHUNK_WALL_LIMIT_MS,
  HOLLANDERSTORES_CHUNK_WALL_LIMIT: Duration.toMillis(
    HOLLANDERSTORES_CHUNK_WALL_LIMIT,
  ),
  UPULLRPARTS_CHUNK_WORK_LIMIT: Duration.toMillis(UPULLRPARTS_CHUNK_WORK_LIMIT),
  CITYMOTORS_CHUNK_DEADLINE_MS,
  BYOT_CHUNK_WORK_MS,
  URGIIS_LAST_PAGE_END_MS,
  URGIIS_PAGE_END_HEADROOM_MS,
};

const MIN_INNER_CUTOFF_HEADROOM_MS = 20_000;

const PAGE_COUNT_BOUNDED_CONTAINER_SOURCES = new Set<string>([
  "row52",
  "pyp",
  "autorecycler",
  "pullapart",
  "pullnsave",
  "gopullit",
]);

const CONNECTOR_FILE_OVERRIDES: Readonly<Record<string, string>> = {
  upullitdavie: "upullit-davie-connector.ts",
  urgiis: "urgiis-run.ts",
};

function parseDurationLiteralMs(
  expr: string,
  fileSource: string,
  seen = new Set<string>(),
): number | null {
  const cleaned = expr.trim().replace(/,$/u, "").trim();
  if (cleaned in KNOWN_DURATION_CONSTANTS_MS) {
    return KNOWN_DURATION_CONSTANTS_MS[cleaned] ?? null;
  }

  const stringMatch = /^["'](\d+)\s*(millis?|seconds?|minutes?)["']$/u.exec(
    cleaned,
  );
  if (stringMatch) {
    const value = Number(stringMatch[1]);
    const unit = stringMatch[2] ?? "";
    if (unit.startsWith("milli")) return value;
    if (unit.startsWith("second")) return value * 1_000;
    if (unit.startsWith("minute")) return value * 60_000;
  }

  const durationCall =
    /^Duration\.(millis|seconds|minutes)\(\s*([\s\S]+?)\s*\)$/u.exec(cleaned);
  if (durationCall) {
    const unit = durationCall[1];
    const inner = parseNumericMs(durationCall[2] ?? "", fileSource, seen);
    if (inner === null) return null;
    if (unit === "millis") return inner;
    if (unit === "seconds") return inner * 1_000;
    if (unit === "minutes") return inner * 60_000;
  }

  const numeric = parseNumericMs(cleaned, fileSource, seen);
  if (numeric !== null) return numeric;

  if (/^[A-Z0-9_]+$/u.test(cleaned) && !seen.has(cleaned)) {
    seen.add(cleaned);
    const declRe = new RegExp(
      `(?:export\\s+)?const\\s+${cleaned}\\s*=\\s*([^;]+);`,
      "u",
    );
    const match = declRe.exec(fileSource);
    if (match?.[1]) {
      return parseDurationLiteralMs(match[1], fileSource, seen);
    }
  }

  return null;
}

function parseNumericMs(
  expr: string,
  fileSource: string,
  seen: Set<string>,
): number | null {
  const cleaned = expr.trim();
  if (/^\d+(?:_\d+)*$/u.test(cleaned)) {
    return Number(cleaned.replaceAll("_", ""));
  }
  const mulMatch = /^(\d+(?:_\d+)*)\s*\*\s*(\d+(?:_\d+)*)$/u.exec(cleaned);
  if (mulMatch) {
    return (
      Number((mulMatch[1] ?? "").replaceAll("_", "")) *
      Number((mulMatch[2] ?? "").replaceAll("_", ""))
    );
  }
  const subMatch = /^([A-Z0-9_]+)\s*-\s*([A-Z0-9_]+|\d+(?:_\d+)*)$/u.exec(
    cleaned,
  );
  if (subMatch) {
    const left = parseDurationLiteralMs(subMatch[1] ?? "", fileSource, seen);
    const right = parseDurationLiteralMs(subMatch[2] ?? "", fileSource, seen);
    if (left === null || right === null) return null;
    return left - right;
  }
  return null;
}

function collectConnectorDeadlineSites(): Array<{
  readonly file: string;
  readonly line: number;
  readonly kind: string;
  readonly rawDuration: string;
  readonly durationMs: number | null;
}> {
  const files = readdirSync(INGESTION_DIR)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .filter(
      (f) =>
        /(?:connector|durable|provider|run)\.ts$/u.test(f) ||
        f === "tap-inventory-connector.ts",
    )
    .sort();

  const sites: Array<{
    readonly file: string;
    readonly line: number;
    readonly kind: string;
    readonly rawDuration: string;
    readonly durationMs: number | null;
  }> = [];

  for (const file of files) {
    const src = readFileSync(path.join(INGESTION_DIR, file), "utf8");
    const re =
      /(ProviderChunkClock\.deadline|Effect\.timeoutFail)\(\s*\{[\s\S]*?duration:\s*([^\n,]+)/gu;
    for (const match of src.matchAll(re)) {
      const idx = match.index ?? 0;
      const line = src.slice(0, idx).split("\n").length;
      const rawDuration = (match[2] ?? "").trim();
      sites.push({
        file,
        line,
        kind: match[1] ?? "",
        rawDuration,
        durationMs: parseDurationLiteralMs(rawDuration, src),
      });
    }
  }
  return sites;
}

describe("container chunk wall-limit CI guard", () => {
  test("shared chunk wall limit stays strictly below CONTAINER_CHUNK_TIMEOUT_MS with safe checkpoint reserve", () => {
    expect(CONTAINER_CHUNK_TIMEOUT_MS).toBe(240_000);
    expect(CONTAINER_CHUNK_CHECKPOINT_RESERVE_MS).toBeGreaterThanOrEqual(
      60_000,
    );
    expect(CONTAINER_CHUNK_WALL_LIMIT_MS).toBe(
      CONTAINER_CHUNK_TIMEOUT_MS - CONTAINER_CHUNK_CHECKPOINT_RESERVE_MS,
    );
    expect(CONTAINER_CHUNK_WALL_LIMIT_MS).toBeLessThan(
      CONTAINER_CHUNK_TIMEOUT_MS,
    );
    expect(Duration.toMillis(PROVIDER_CHUNK_WALL_LIMIT)).toBe(
      CONTAINER_CHUNK_WALL_LIMIT_MS,
    );
  });

  test("Kernel max browser billing bound and session leases stay consistent with container chunk timeout", () => {
    expect(KERNEL_MAX_BROWSER_MS).toBe(
      CONTAINER_CHUNK_TIMEOUT_MS + KERNEL_SESSION_TIMEOUT_SECONDS * 1_000,
    );
    expect(KERNEL_MAX_BROWSER_MS).toBeGreaterThanOrEqual(
      Duration.toMillis(PROVIDER_CHUNK_WALL_LIMIT) +
        KERNEL_SESSION_TIMEOUT_SECONDS * 1_000,
    );
    for (const source of KERNEL_SOURCES) {
      expect(KernelSessions.policy(source).leaseMs).toBeGreaterThan(
        KERNEL_MAX_BROWSER_MS,
      );
    }
  });

  test("every exported chunk wall and soft-deadline constant stays at or below CONTAINER_CHUNK_WALL_LIMIT_MS", () => {
    const exported: ReadonlyArray<readonly [string, number]> = [
      [
        "HOLLANDERSTORES_CHUNK_WALL_LIMIT",
        Duration.toMillis(HOLLANDERSTORES_CHUNK_WALL_LIMIT),
      ],
      [
        "UPULLRPARTS_CHUNK_WORK_LIMIT",
        Duration.toMillis(UPULLRPARTS_CHUNK_WORK_LIMIT),
      ],
      ["CITYMOTORS_CHUNK_DEADLINE_MS", CITYMOTORS_CHUNK_DEADLINE_MS],
      ["BYOT_CHUNK_WORK_MS", BYOT_CHUNK_WORK_MS],
      ["URGIIS_LAST_PAGE_END_MS", URGIIS_LAST_PAGE_END_MS],
      ["MIDWAY_CHUNK_SOFT_MS", MIDWAY_CHUNK_SOFT_MS],
      ["PICKAPARTVA_SEARCH_CHUNK_SOFT_MS", PICKAPARTVA_SEARCH_CHUNK_SOFT_MS],
    ];
    for (const [name, ms] of exported) {
      expect(
        ms,
        `${name} (${ms} ms) must be <= CONTAINER_CHUNK_WALL_LIMIT_MS (${CONTAINER_CHUNK_WALL_LIMIT_MS} ms)`,
      ).toBeLessThanOrEqual(CONTAINER_CHUNK_WALL_LIMIT_MS);
    }
  });

  test("inner page cutoffs and soft deadlines stay strictly below CONTAINER_CHUNK_WALL_LIMIT_MS with pacing headroom", () => {
    const maxInnerCutoffMs =
      CONTAINER_CHUNK_WALL_LIMIT_MS - MIN_INNER_CUTOFF_HEADROOM_MS;

    const exportedCutoffs: ReadonlyArray<readonly [string, number]> = [
      ["URGIIS_LAST_PAGE_END_MS", URGIIS_LAST_PAGE_END_MS],
      ["PICKAPARTVA_SEARCH_CHUNK_SOFT_MS", PICKAPARTVA_SEARCH_CHUNK_SOFT_MS],
      ["MIDWAY_CHUNK_SOFT_MS", MIDWAY_CHUNK_SOFT_MS],
    ];
    for (const [name, ms] of exportedCutoffs) {
      expect(
        ms,
        `${name} (${ms} ms) must leave at least ${MIN_INNER_CUTOFF_HEADROOM_MS} ms headroom below CONTAINER_CHUNK_WALL_LIMIT_MS (${CONTAINER_CHUNK_WALL_LIMIT_MS} ms)`,
      ).toBeLessThanOrEqual(maxInnerCutoffMs);
    }

    expect(ALLIED_PAGE_WORK_BUDGET_MS).toBeGreaterThan(0);
    expect(ALLIED_PAGE_WORK_BUDGET_MS).toBeLessThan(
      CONTAINER_CHUNK_WALL_LIMIT_MS,
    );
    expect(UPULLIT_DAVIE_PAGE_WORK_BUDGET_MS).toBeGreaterThan(0);
    expect(UPULLIT_DAVIE_PAGE_WORK_BUDGET_MS).toBeLessThan(
      CONTAINER_CHUNK_WALL_LIMIT_MS,
    );

    // Scan every *_CHUNK_SOFT_DEADLINE_MS, *_CHUNK_START_CUTOFF_MS, and
    // CRAWL_DEADLINE across src/server/ingestion/ so no connector can ever
    // equal or exceed the outer 180 s chunk wall limit.
    const files = readdirSync(INGESTION_DIR)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .sort();
    const scannedCutoffs: Array<{
      readonly file: string;
      readonly name: string;
      readonly ms: number | null;
    }> = [];
    for (const file of files) {
      const src = readFileSync(path.join(INGESTION_DIR, file), "utf8");
      const re =
        /(?:export\s+)?const\s+([A-Z0-9_]+(?:CHUNK_SOFT_DEADLINE_MS|CHUNK_START_CUTOFF_MS|LAST_PAGE_END_MS|CRAWL_DEADLINE))\s*=\s*([^;]+);/gu;
      for (const match of src.matchAll(re)) {
        const name = match[1] ?? "";
        const raw = (match[2] ?? "").trim();
        scannedCutoffs.push({
          file,
          name,
          ms: parseDurationLiteralMs(raw, src),
        });
      }
    }
    expect(scannedCutoffs.length).toBeGreaterThanOrEqual(10);
    for (const entry of scannedCutoffs) {
      expect(
        entry.ms,
        `Unresolved inner cutoff ${entry.name} in ${entry.file}`,
      ).not.toBeNull();
      expect(
        entry.ms ?? Infinity,
        `Inner cutoff ${entry.name} in ${entry.file} (${entry.ms} ms) must be <= ${maxInnerCutoffMs} ms (at least ${MIN_INNER_CUTOFF_HEADROOM_MS} ms below ${CONTAINER_CHUNK_WALL_LIMIT_MS} ms)`,
      ).toBeLessThanOrEqual(maxInnerCutoffMs);
    }
  });

  test("every legacy connector chunk deadline in src/server/ingestion resolves to <= CONTAINER_CHUNK_WALL_LIMIT_MS (< CONTAINER_CHUNK_TIMEOUT_MS)", () => {
    const sites = collectConnectorDeadlineSites();
    expect(sites.length).toBeGreaterThan(80);

    const unresolved = sites.filter((s) => s.durationMs === null);
    expect(
      unresolved,
      `Unresolved connector deadline expression(s): ${JSON.stringify(unresolved)}`,
    ).toEqual([]);

    const violations = sites.filter(
      (s) =>
        s.durationMs !== null && s.durationMs > CONTAINER_CHUNK_WALL_LIMIT_MS,
    );
    expect(
      violations,
      `Connector chunk deadline(s) exceed CONTAINER_CHUNK_WALL_LIMIT_MS (${CONTAINER_CHUNK_WALL_LIMIT_MS} ms, timeout=${CONTAINER_CHUNK_TIMEOUT_MS} ms): ${JSON.stringify(violations)}`,
    ).toEqual([]);
  });

  test("every CONTAINER_ONLY_SOURCES crawler is either wall-bounded <= CONTAINER_CHUNK_WALL_LIMIT_MS or explicitly page-count bounded", () => {
    const sitesByFile = new Map<string, number[]>();
    for (const site of collectConnectorDeadlineSites()) {
      if (site.durationMs === null) continue;
      const list = sitesByFile.get(site.file) ?? [];
      list.push(site.durationMs);
      sitesByFile.set(site.file, list);
    }

    for (const source of CONTAINER_ONLY_SOURCES) {
      if (PAGE_COUNT_BOUNDED_CONTAINER_SOURCES.has(source)) continue;
      const file = CONNECTOR_FILE_OVERRIDES[source] ?? `${source}-connector.ts`;
      const deadlines = sitesByFile.get(file);
      expect(
        deadlines && deadlines.length > 0,
        `Container-only source "${source}" (${file}) must declare a chunk deadline <= ${CONTAINER_CHUNK_WALL_LIMIT_MS} ms or be audited in PAGE_COUNT_BOUNDED_CONTAINER_SOURCES`,
      ).toBe(true);
      for (const ms of deadlines ?? []) {
        expect(ms).toBeLessThanOrEqual(CONTAINER_CHUNK_WALL_LIMIT_MS);
        expect(ms).toBeLessThan(CONTAINER_CHUNK_TIMEOUT_MS);
      }
    }
  });
});
