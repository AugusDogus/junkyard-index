import { describe, expect, it } from "bun:test";
import {
  createRunDiagnosticCollector,
  MAX_DIAGNOSTIC_ERRORS,
  MAX_DIAGNOSTIC_WARNINGS,
  sanitizeDiagnosticText,
  serializeRunDiagnostics,
} from "./run-diagnostics.ts";

describe("run-diagnostics", () => {
  it("sanitizes credentials and truncates oversized diagnostic text", () => {
    const raw =
      "Proxy https://user:supersecret@proxy.example.invalid/path?token=abc123&ok=1 failed with Authorization Bearer eyJhbGciOiJIUzI1NiJ9";

    const sanitized = sanitizeDiagnosticText(raw);

    expect(sanitized).not.toContain("supersecret");
    expect(sanitized).not.toContain("abc123");
    expect(sanitized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(sanitized).toContain("https://[redacted]@proxy.example.invalid/path?token=[redacted]");
    expect(sanitized).toContain("Bearer [redacted]");

    const long = sanitizeDiagnosticText("x".repeat(600), 40);
    expect(long.length).toBe(40);
    expect(long.endsWith(" [truncated]")).toBe(true);
  });

  it("extracts blocked and preserved yard reasons from cursors, checkpointState, and chunk yardIssues", () => {
    const collector = createRunDiagnosticCollector();

    collector.recordChunk({
      cursor: {
        source: "urgiis",
        completed: [
          { code: "higgins", accepted: 1100 },
          { code: "norbs", blocked: "Model page failed 3 attempts: HTTP 403" },
          { code: "stroud", blocked: "Closing badge drift 14 exceeded limit 5" },
        ],
      },
      checkpointState: {
        preserved: [{ code: "standard", reason: "Closing census drifted by 12 cars" }],
      },
      yardIssues: [
        {
          code: "tilghmans",
          disposition: "blocked",
          reason: "Owner page returned empty listing table",
        },
      ],
      warnings: [
        "Norbs reused prior listings on 2 model pages",
        "Norbs reused prior listings on 2 model pages",
      ],
      errors: ["Chunk error 1"],
    });

    const record = collector.finalize({
      source: "urgiis",
      day: "2026-12-24",
      runId: "cf-urgiis-2026-12-24-1",
      recordedAt: 1798132477000,
      outcome: "rejected",
      error: "SourceCensusConflict: URG yard higgins is below half its previous count.",
    });

    expect(record.yardIssues).toEqual([
      {
        code: "norbs",
        disposition: "blocked",
        reason: "Model page failed 3 attempts: HTTP 403",
      },
      {
        code: "standard",
        disposition: "preserved",
        reason: "Closing census drifted by 12 cars",
      },
      {
        code: "stroud",
        disposition: "blocked",
        reason: "Closing badge drift 14 exceeded limit 5",
      },
      {
        code: "tilghmans",
        disposition: "blocked",
        reason: "Owner page returned empty listing table",
      },
    ]);
    expect(record.warnings).toEqual(["Norbs reused prior listings on 2 model pages"]);
    expect(record.errors).toEqual(["Chunk error 1"]);
    expect(record.preservedYards).toEqual(["standard"]);
  });

  it("bounds warnings, errors, and serialized JSON size", () => {
    const collector = createRunDiagnosticCollector();

    collector.recordChunk({
      cursor: null,
      warnings: Array.from(
        { length: MAX_DIAGNOSTIC_WARNINGS + 20 },
        (_, i) => `warning-${i}-${"w".repeat(200)}`,
      ),
      errors: Array.from(
        { length: MAX_DIAGNOSTIC_ERRORS + 20 },
        (_, i) => `error-${i}-${"e".repeat(200)}`,
      ),
    });

    const record = collector.finalize({
      source: "urgiis",
      day: "2026-12-24",
      runId: "cf-urgiis-2026-12-24-2",
      recordedAt: 1798132477000,
      outcome: "held",
      error: "Fatal error",
    });

    expect(record.warnings).toHaveLength(MAX_DIAGNOSTIC_WARNINGS);
    expect(record.errors).toHaveLength(MAX_DIAGNOSTIC_ERRORS);

    const bounded = serializeRunDiagnostics(record, 2048);
    expect(new TextEncoder().encode(bounded).byteLength).toBeLessThanOrEqual(2048);
  });

  it("collects, sanitizes, and round-trips deferral diagnostics through checkpoint and finalize", () => {
    const collector = createRunDiagnosticCollector();

    collector.recordChunk({
      cursor: { phase: "models" },
      errors: [],
      deferral: {
        status: "timeout",
        retryAfter: null,
        elapsedMs: 30_000,
        kind: "transient",
        message: "Calton timed out via https://user:secret@proxy.example/path",
      },
    });

    expect(collector.hasNotableFindings()).toBe(true);
    const cp = collector.toCheckpoint();
    expect(cp?.deferrals).toEqual([
      {
        status: "timeout",
        retryAfter: null,
        elapsedMs: 30_000,
        kind: "transient",
        message: "Calton timed out via https://[redacted]@proxy.example/path",
      },
    ]);

    const restored = createRunDiagnosticCollector(cp);

    restored.recordChunk({
      cursor: { phase: "models" },
      errors: [],
      deferral: {
        status: 429,
        retryAfter: "120",
        elapsedMs: 410,
        kind: "refusal",
      },
    });

    const finalized = restored.finalize({
      source: "calton",
      day: "2026-12-24",
      runId: "cf-calton-2026-12-24-1",
      recordedAt: 1798132477000,
      outcome: "held",
      error: "Pass cooldown saved; checkpoint resumes after 300000 ms.",
    });

    expect(finalized.deferrals).toEqual([
      {
        status: "timeout",
        retryAfter: null,
        elapsedMs: 30_000,
        kind: "transient",
        message: "Calton timed out via https://[redacted]@proxy.example/path",
      },
      {
        status: 429,
        retryAfter: "120",
        elapsedMs: 410,
        kind: "refusal",
      },
    ]);
  });
});
