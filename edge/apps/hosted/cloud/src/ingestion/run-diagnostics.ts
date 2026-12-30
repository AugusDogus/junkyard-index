import { IngestionSource } from "@junkyard-index/inventory/source";
import { Option, Schema } from "effect";
import type { CensusPlan } from "../publication/contracts.ts";
import {
  ChunkDeferralDiagnostic,
  type ChunkResponse,
  ChunkYardIssue,
  IngestionDay,
  YardRead,
} from "./contracts.ts";

const natural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

const MAX_DIAGNOSTIC_TEXT_CHARS = 500;
const MAX_DIAGNOSTIC_YARD_ISSUES = 100;
const MAX_DIAGNOSTIC_DEFERRALS = 50;
export const MAX_DIAGNOSTIC_WARNINGS = 50;
export const MAX_DIAGNOSTIC_ERRORS = 50;
const MAX_DIAGNOSTICS_JSON_BYTES = 64 * 1024;

export const CheckpointDiagnostics = Schema.Struct({
  acceptedYards: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  preservedYards: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  yardIssues: Schema.Array(ChunkYardIssue),
  warnings: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
  deferrals: Schema.optionalKey(Schema.Array(ChunkDeferralDiagnostic)),
  yardReads: Schema.optionalKey(Schema.Array(YardRead)),
});

export type CheckpointDiagnostics = typeof CheckpointDiagnostics.Type;

export const RunDiagnostics = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  day: IngestionDay,
  runId: Schema.NonEmptyString,
  recordedAt: natural,
  outcome: Schema.Literals(["published", "rejected", "held"]),
  error: Schema.optionalKey(Schema.String),
  peakRssBytes: Schema.optionalKey(natural),
  peakRssMiB: Schema.optionalKey(Schema.Finite),
  acceptedYards: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  preservedYards: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  yardIssues: Schema.Array(ChunkYardIssue),
  warnings: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
  deferrals: Schema.optionalKey(Schema.Array(ChunkDeferralDiagnostic)),
  yardReads: Schema.optionalKey(Schema.Array(YardRead)),
});

export type RunDiagnostics = typeof RunDiagnostics.Type;

const BlockedCompletionEntry = Schema.Struct({
  code: Schema.NonEmptyString,
  blocked: Schema.NonEmptyString,
});

const PreservedYardReasonEntry = Schema.Struct({
  code: Schema.NonEmptyString,
  reason: Schema.NonEmptyString,
});

const DiagnosticEnvelope = Schema.Struct({
  completed: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  preserved: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});

const decodeDiagnosticEnvelope = Schema.decodeUnknownOption(DiagnosticEnvelope);
const decodeBlockedCompletion = Schema.decodeUnknownOption(BlockedCompletionEntry);
const decodePreservedYardReason = Schema.decodeUnknownOption(PreservedYardReasonEntry);
const decodeNonEmptyString = Schema.decodeUnknownOption(Schema.NonEmptyString);

const URL_USERINFO_RE = /(https?:\/\/)([^/\s@]+)@/giu;
const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/giu;

const SECRET_QUERY_PARAM_RE =
  /([?&](?:access_token|token|api_key|apikey|secret|password|auth)=)[^&\s]+/giu;

export function sanitizeDiagnosticText(raw: string, maxChars = MAX_DIAGNOSTIC_TEXT_CHARS): string {
  const redacted = raw
    .replace(URL_USERINFO_RE, "$1[redacted]@")
    .replace(BEARER_TOKEN_RE, "$1[redacted]")
    .replace(SECRET_QUERY_PARAM_RE, "$1[redacted]")
    .trim();

  if (redacted.length <= maxChars) return redacted;

  return `${redacted.slice(0, Math.max(0, maxChars - 12))} [truncated]`;
}

interface ExtractedYardDiagnostics {
  readonly issues: readonly ChunkYardIssue[];
  readonly preservedCodes: readonly string[];
}

function extractYardDiagnostics(
  envelope: Option.Option<typeof DiagnosticEnvelope.Type>,
): ExtractedYardDiagnostics {
  if (Option.isNone(envelope)) return { issues: [], preservedCodes: [] };

  const issues: ChunkYardIssue[] = [];
  const preservedCodes: string[] = [];

  if (envelope.value.completed !== undefined) {
    for (const entry of envelope.value.completed) {
      const blocked = decodeBlockedCompletion(entry);

      if (Option.isNone(blocked)) continue;

      const code = blocked.value.code.trim();
      const reason = sanitizeDiagnosticText(blocked.value.blocked);

      if (code.length > 0 && reason.length > 0) {
        issues.push({
          code,
          disposition: "blocked",
          reason,
        });
      }
    }
  }

  if (envelope.value.preserved !== undefined) {
    for (const entry of envelope.value.preserved) {
      const plainCode = decodeNonEmptyString(entry);

      if (Option.isSome(plainCode)) {
        const trimmed = plainCode.value.trim();

        if (trimmed.length > 0) preservedCodes.push(trimmed);

        continue;
      }

      const preserved = decodePreservedYardReason(entry);

      if (Option.isNone(preserved)) continue;

      const code = preserved.value.code.trim();
      const reason = sanitizeDiagnosticText(preserved.value.reason);

      if (code.length > 0 && reason.length > 0) {
        preservedCodes.push(code);
        issues.push({
          code,
          disposition: "preserved",
          reason,
        });
      }
    }
  }

  return { issues, preservedCodes };
}

export interface RunDiagnosticCollector {
  readonly reset: () => void;
  readonly recordChunk: (
    chunk: Pick<
      ChunkResponse,
      "cursor" | "checkpointState" | "errors" | "warnings" | "yardIssues" | "yardReads" | "deferral"
    >,
  ) => void;
  readonly recordYardIssue: (issue: ChunkYardIssue) => void;
  readonly recordWarning: (warning: string) => void;
  readonly preservedYardCodes: () => ReadonlySet<string>;
  readonly recordPlanYards: (yards: CensusPlan["yards"]) => void;
  readonly hasNotableFindings: () => boolean;
  readonly toCheckpoint: () => CheckpointDiagnostics | undefined;
  readonly finalize: (params: {
    readonly source: IngestionSource;
    readonly day: typeof IngestionDay.Type;
    readonly runId: string;
    readonly recordedAt: number;
    readonly outcome: RunDiagnostics["outcome"];
    readonly error?: string;
  }) => RunDiagnostics;
}

export function createRunDiagnosticCollector(
  initial?: CheckpointDiagnostics,
): RunDiagnosticCollector {
  const yardIssuesByCode = new Map<string, ChunkYardIssue>();
  const acceptedYards = new Set<string>();
  const preservedYards = new Set<string>();
  const warnings = new Set<string>();
  const errors = new Set<string>();
  const deferrals: ChunkDeferralDiagnostic[] = [];
  const yardReads = new Map<string, YardRead>();

  const addYardRead = (read: YardRead) => {
    const prior = yardReads.get(read.host);

    if (prior === undefined) {
      if (yardReads.size < MAX_DIAGNOSTIC_YARD_ISSUES) yardReads.set(read.host, read);

      return;
    }

    yardReads.set(read.host, {
      host: read.host,
      // It opened tonight if it opened in any chunk.
      opened: prior.opened === true || read.opened === true ? true : (read.opened ?? prior.opened),
      opens: prior.opens + read.opens,
      pages: prior.pages + read.pages,
      seconds: prior.seconds + read.seconds,
      usd: Number((prior.usd + read.usd).toFixed(5)),
    });
  };

  const sortedYardReads = () =>
    [...yardReads.values()].sort((a, b) => a.host.localeCompare(b.host));

  const addDeferral = (deferral: ChunkDeferralDiagnostic) => {
    if (deferrals.length >= MAX_DIAGNOSTIC_DEFERRALS) return;

    const cleanMessage =
      deferral.message !== undefined ? sanitizeDiagnosticText(deferral.message) : undefined;

    let entry: ChunkDeferralDiagnostic = {
      status: deferral.status,
      retryAfter: deferral.retryAfter,
      elapsedMs: deferral.elapsedMs,
    };

    if (deferral.kind !== undefined) entry = { ...entry, kind: deferral.kind };

    if (cleanMessage !== undefined && cleanMessage.length > 0)
      entry = { ...entry, message: cleanMessage };

    deferrals.push(entry);
  };

  const addYardIssue = (issue: ChunkYardIssue) => {
    const code = issue.code.trim();
    const reason = sanitizeDiagnosticText(issue.reason);

    if (code.length === 0 || reason.length === 0) return;

    if (!yardIssuesByCode.has(code) && yardIssuesByCode.size >= MAX_DIAGNOSTIC_YARD_ISSUES) return;

    yardIssuesByCode.set(code, {
      code,
      disposition: issue.disposition,
      reason,
    });
  };

  const addWarning = (raw: string) => {
    const clean = sanitizeDiagnosticText(raw);

    if (clean.length === 0 || warnings.has(clean) || warnings.size >= MAX_DIAGNOSTIC_WARNINGS)
      return;

    warnings.add(clean);
  };

  const addError = (raw: string) => {
    const clean = sanitizeDiagnosticText(raw);

    if (clean.length === 0 || errors.has(clean) || errors.size >= MAX_DIAGNOSTIC_ERRORS) return;

    errors.add(clean);
  };

  if (initial) {
    for (const code of initial.acceptedYards ?? []) {
      if (code.trim().length > 0) acceptedYards.add(code.trim());
    }

    for (const code of initial.preservedYards ?? []) {
      if (code.trim().length > 0) preservedYards.add(code.trim());
    }

    for (const issue of initial.yardIssues) addYardIssue(issue);

    for (const warning of initial.warnings) addWarning(warning);

    for (const error of initial.errors) addError(error);

    for (const deferral of initial.deferrals ?? []) addDeferral(deferral);

    for (const read of initial.yardReads ?? []) addYardRead(read);
  }

  return {
    reset() {
      yardIssuesByCode.clear();
      acceptedYards.clear();
      preservedYards.clear();
      warnings.clear();
      errors.clear();
      deferrals.length = 0;
      yardReads.clear();
    },

    recordChunk(chunk) {
      if (chunk.yardIssues) {
        for (const issue of chunk.yardIssues) {
          addYardIssue(issue);

          if (issue.disposition === "preserved" && issue.code.trim().length > 0)
            preservedYards.add(issue.code.trim());
        }
      }

      for (const extracted of [
        extractYardDiagnostics(decodeDiagnosticEnvelope(chunk.cursor)),
        extractYardDiagnostics(decodeDiagnosticEnvelope(chunk.checkpointState)),
      ]) {
        for (const code of extracted.preservedCodes) preservedYards.add(code);

        for (const issue of extracted.issues) addYardIssue(issue);
      }

      if (chunk.warnings) {
        for (const warning of chunk.warnings) addWarning(warning);
      }

      for (const error of chunk.errors) addError(error);

      if (chunk.deferral) addDeferral(chunk.deferral);

      for (const read of chunk.yardReads ?? []) addYardRead(read);
    },

    recordYardIssue(issue) {
      addYardIssue(issue);

      if (issue.disposition === "preserved" && issue.code.trim().length > 0)
        preservedYards.add(issue.code.trim());
    },

    recordWarning(warning) {
      addWarning(warning);
    },

    preservedYardCodes() {
      const codes = new Set<string>(preservedYards);

      for (const issue of yardIssuesByCode.values()) {
        if (issue.disposition === "preserved") codes.add(issue.code);
      }

      return codes;
    },

    recordPlanYards(yards) {
      acceptedYards.clear();
      preservedYards.clear();

      for (const yard of yards) {
        if (yard.disposition === "accepted") acceptedYards.add(yard.code);
        else preservedYards.add(yard.code);
      }
    },

    hasNotableFindings() {
      return (
        yardIssuesByCode.size > 0 ||
        preservedYards.size > 0 ||
        warnings.size > 0 ||
        errors.size > 0 ||
        deferrals.length > 0 ||
        yardReads.size > 0
      );
    },

    toCheckpoint() {
      if (
        yardIssuesByCode.size === 0 &&
        acceptedYards.size === 0 &&
        preservedYards.size === 0 &&
        warnings.size === 0 &&
        errors.size === 0 &&
        deferrals.length === 0 &&
        yardReads.size === 0
      )
        return undefined;

      const sortedAccepted = [...acceptedYards].sort((a, b) => a.localeCompare(b));
      const sortedPreserved = [...preservedYards].sort((a, b) => a.localeCompare(b));

      const sortedIssues = [...yardIssuesByCode.values()].sort((a, b) =>
        a.code.localeCompare(b.code),
      );

      let result: CheckpointDiagnostics = {
        yardIssues: sortedIssues,
        warnings: [...warnings],
        errors: [...errors],
      };

      if (sortedAccepted.length > 0) result = { ...result, acceptedYards: sortedAccepted };

      if (sortedPreserved.length > 0) result = { ...result, preservedYards: sortedPreserved };

      if (deferrals.length > 0) result = { ...result, deferrals: [...deferrals] };

      if (yardReads.size > 0) result = { ...result, yardReads: sortedYardReads() };

      return result;
    },

    finalize(params) {
      const sortedAccepted = [...acceptedYards].sort((a, b) => a.localeCompare(b));
      const sortedPreserved = [...preservedYards].sort((a, b) => a.localeCompare(b));

      const sortedIssues = [...yardIssuesByCode.values()].sort((a, b) =>
        a.code.localeCompare(b.code),
      );

      const cleanError =
        params.error !== undefined ? sanitizeDiagnosticText(params.error) : undefined;

      let result: RunDiagnostics = {
        version: 1,
        source: params.source,
        day: params.day,
        runId: params.runId,
        recordedAt: params.recordedAt,
        outcome: params.outcome,
        yardIssues: sortedIssues,
        warnings: [...warnings],
        errors: [...errors],
      };

      if (cleanError !== undefined && cleanError.length > 0)
        result = { ...result, error: cleanError };

      if (sortedAccepted.length > 0) result = { ...result, acceptedYards: sortedAccepted };

      if (sortedPreserved.length > 0) result = { ...result, preservedYards: sortedPreserved };

      if (deferrals.length > 0) result = { ...result, deferrals: [...deferrals] };

      if (yardReads.size > 0) result = { ...result, yardReads: sortedYardReads() };

      return result;
    },
  };
}

const encoder = new TextEncoder();

export function serializeRunDiagnostics(
  record: RunDiagnostics,
  maxBytes = MAX_DIAGNOSTICS_JSON_BYTES,
): string {
  const yardIssues = [...record.yardIssues];
  const warnings = [...record.warnings];
  const errors = [...record.errors];
  const deferrals = record.deferrals ? [...record.deferrals] : undefined;

  const encodeCurrent = () => {
    const base: RunDiagnostics = {
      ...record,
      yardIssues,
      warnings,
      errors,
    };

    return JSON.stringify(
      deferrals !== undefined && deferrals.length > 0 ? { ...base, deferrals } : base,
    );
  };

  let body = encodeCurrent();

  while (encoder.encode(body).byteLength > maxBytes) {
    if (warnings.length > 0) {
      warnings.pop();
    } else if (errors.length > 0) {
      errors.pop();
    } else if (deferrals && deferrals.length > 0) {
      deferrals.pop();
    } else if (yardIssues.length > 0) {
      yardIssues.pop();
    } else {
      break;
    }

    body = encodeCurrent();
  }

  return body;
}

const decodeRunDiagnostics = Schema.decodeUnknownOption(Schema.fromJsonString(RunDiagnostics));

/** The yard issues of a stored record, or none when it cannot be read. */
export const parseYardIssues = (body: string): readonly ChunkYardIssue[] => {
  const record = decodeRunDiagnostics(body);

  return Option.isSome(record) ? record.value.yardIssues : [];
};
