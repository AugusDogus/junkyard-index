import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { Option, Schema } from "effect";
import {
  sanitizeAutonomousSegment,
  URGIIS_TENANT_CODES,
  type UrgiisTenantCode,
} from "./autonomous-coordinator.ts";
import type { IngestionDay } from "./contracts.ts";
import type { TerminalCursorRecord } from "./handoff-store.ts";

const PACKED_PREFIX = "gzip:";
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;

const UrgiisCensusDocument = Schema.Struct({
  version: Schema.Literal(1),
  tenants: Schema.Array(
    Schema.Struct({
      code: Schema.NonEmptyString,
      scope: Schema.NonEmptyString,
      acceptedAt: Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
      entries: Schema.Array(Schema.Unknown),
    }),
  ),
});

export type UrgiisCensusDocument = typeof UrgiisCensusDocument.Type;

export type UrgiisPackedStateInput = Readonly<{ packedState: string; stateHash?: string | null }>;

const decodeCensusJson = Schema.decodeUnknownOption(Schema.fromJsonString(UrgiisCensusDocument));

export const tenantTerminalCursorKey = (code: UrgiisTenantCode) =>
  `terminal-cursor/v1/urgiis:${code}.json`;

/** Exact FNV-1a 32-bit fingerprint matching `src/server/ingestion/urgiis-traversal.ts`. */
export function urgiisFingerprintJson(encoded: string): string {
  let hash = 2166136261;

  for (let i = 0; i < encoded.length; i += 1) {
    const c = encoded.charCodeAt(i);
    hash = Math.imul(hash ^ c, 16777619);

    if (c >= 0xd800 && c <= 0xdbff && i + 1 < encoded.length) {
      const next = encoded.charCodeAt(i + 1);

      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
  }

  return (hash >>> 0).toString(16).padStart(8, "0");
}

export const packCensusState = (census: UrgiisCensusDocument) =>
  PACKED_PREFIX + gzipSync(JSON.stringify(census)).toString("base64");

export function parsePackedCensusState(
  wire: string,
  expectedHash?: string | null,
): UrgiisCensusDocument | null {
  try {
    const json = wire.startsWith(PACKED_PREFIX)
      ? gunzipSync(Buffer.from(wire.slice(PACKED_PREFIX.length), "base64"), {
          maxOutputLength: MAX_UNPACKED_BYTES,
        }).toString("utf8")
      : wire;

    const d = decodeCensusJson(json);

    return Option.isSome(d) &&
      (!expectedHash || urgiisFingerprintJson(JSON.stringify(d.value)) === expectedHash)
      ? d.value
      : null;
  } catch {
    return null;
  }
}

const readEntries = (input: UrgiisPackedStateInput | null) =>
  input ? (parsePackedCensusState(input.packedState, input.stateHash)?.tenants ?? []) : [];

function buildPackage(
  runnerKey: string,
  scope: string,
  day: typeof IngestionDay.Type,
  runId: string,
  publishedAt: number,
  census: UrgiisCensusDocument,
  stateId: string,
) {
  const statePath = `terminal-checkpoint-state/v1/${runnerKey}/${sanitizeAutonomousSegment(runId)}/${stateId}.json.gz`;
  const stateHash = urgiisFingerprintJson(JSON.stringify(census));

  const base = {
    source: "urgiis" as const,
    version: 2 as const,
    scope,
    startedAt: publishedAt,
    runKind: "incremental" as const,
    asOf: publishedAt,
    statePath,
    stateHash,
    requests: 0,
    bytes: 0,
    completed: census.tenants.map((e) => ({ code: e.code, accepted: 1 })),
    phase: "complete" as const,
  };

  const checksum = `e1-${urgiisFingerprintJson(JSON.stringify({ ...base, statePath: undefined }))}`;

  const terminalCursor = { ...base, checksum };

  const cursorRecord: TerminalCursorRecord = {
    version: 1,
    source: "urgiis",
    day,
    runId,
    publishedAt,
    terminalCursor,
    checkpointStatePath: statePath,
  };

  return {
    statePath,
    stateHash,
    packedState: packCensusState(census),
    terminalCursor,
    cursorRecord,
  };
}

function pickNewer(
  mono: UrgiisCensusDocument["tenants"][number] | null,
  own: UrgiisCensusDocument["tenants"][number] | null,
) {
  const useOwn = own !== null && (mono === null || own.acceptedAt >= mono.acceptedAt);
  const chosen = useOwn ? own : mono;

  return chosen ? { chosen, useOwn } : null;
}

export function extractTenantTerminalState(
  tenantCode: UrgiisTenantCode,
  day: typeof IngestionDay.Type,
  runId: string,
  monolithic: UrgiisPackedStateInput | null,
  perTenant: UrgiisPackedStateInput | null = null,
  stateId: string = randomUUID(),
) {
  const picked = pickNewer(
    readEntries(monolithic).find((i) => i.code === tenantCode) ?? null,
    readEntries(perTenant).find((i) => i.code === tenantCode) ?? null,
  );

  if (!picked) return null;

  const pkg = buildPackage(
    `urgiis:${tenantCode}`,
    picked.chosen.scope,
    day,
    runId,
    picked.chosen.acceptedAt,
    { version: 1, tenants: [picked.chosen] },
    stateId,
  );

  return {
    tenantCode,
    sourceUsed: picked.useOwn ? ("per_tenant" as const) : ("monolithic" as const),
    acceptedAt: picked.chosen.acceptedAt,
    ...pkg,
  };
}

export function mergeTenantsIntoMonolithicState(
  day: typeof IngestionDay.Type,
  runId: string,
  monolithic: UrgiisPackedStateInput | null,
  perTenantStates: ReadonlyMap<UrgiisTenantCode, UrgiisPackedStateInput>,
  stateId: string = randomUUID(),
) {
  const monoByCode = new Map(readEntries(monolithic).map((e) => [e.code, e]));
  const mergedTenants: UrgiisTenantCode[] = [];
  const updatedFromPerTenant: UrgiisTenantCode[] = [];
  const tenants: UrgiisCensusDocument["tenants"][number][] = [];

  for (const code of URGIIS_TENANT_CODES) {
    const own = readEntries(perTenantStates.get(code) ?? null).find((i) => i.code === code) ?? null;
    const picked = pickNewer(monoByCode.get(code) ?? null, own);

    if (!picked) continue;

    mergedTenants.push(code);
    tenants.push(picked.chosen);

    if (picked.useOwn) updatedFromPerTenant.push(code);
  }

  if (tenants.length === 0) return null;

  const census: UrgiisCensusDocument = { version: 1, tenants };
  const publishedAt = tenants.reduce((max, i) => Math.max(max, i.acceptedAt), 0);
  const scope = urgiisFingerprintJson(JSON.stringify({ mergedTenants }));

  return {
    mergedTenants,
    updatedFromPerTenant,
    census,
    ...buildPackage("urgiis", scope, day, runId, publishedAt, census, stateId),
  };
}
