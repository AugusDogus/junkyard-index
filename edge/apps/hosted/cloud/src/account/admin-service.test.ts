import { describe, expect, test } from "bun:test";
import type { AdminSourceRow } from "./admin-contract.ts";
import { isCheckpointResumeMessage, sourceSeverity } from "./admin-service.ts";

function row(overrides: Partial<AdminSourceRow>): AdminSourceRow {
  return {
    source: "sample",
    todayDay: "2026-12-16",
    todayPublished: false,
    todayRejected: false,
    todayResuming: false,
    todayAttempts: 1,
    lastError: null,
    lastCompletedAt: 1797447000000,
    latestPublishedAt: 1797360000000,
    liveVehicles: 100,
    liveYards: 1,
    runs14d: 14,
    published14d: 14,
    rejected14d: 0,
    ownerPaused: false,
    flagPaused: false,
    ...overrides,
  };
}

describe("admin source status classification", () => {
  test("recognizes soft-deadline and cooldown checkpoint messages as resuming", () => {
    expect(
      isCheckpointResumeMessage("Pass soft deadline reached; checkpoint saved for resume."),
    ).toBe(true);
    expect(
      isCheckpointResumeMessage("Pass cooldown saved; checkpoint resumes after 300000 ms."),
    ).toBe(true);
    expect(
      isCheckpointResumeMessage("Pass cooldown saved; checkpoint resumes after 600000 ms."),
    ).toBe(true);
    expect(
      isCheckpointResumeMessage(
        "Pass cooldown saved; checkpoint resumes after 60000 ms (container unavailable 1/6).",
      ),
    ).toBe(true);
    expect(isCheckpointResumeMessage("Container returned HTTP 500: boom")).toBe(false);
    expect(isCheckpointResumeMessage(null)).toBe(false);
  });

  test("sorts real errors and rejections ahead of paused, resuming, pending, and published", () => {
    const errored = row({ source: "allied", lastError: "Allied request timeout" });
    const rejected = row({ source: "oem", todayRejected: true });
    const paused = row({ source: "alsauto", flagPaused: true });

    const resuming = row({
      source: "hollanderstores",
      todayResuming: true,
      lastError: "Pass soft deadline reached; checkpoint saved for resume.",
    });

    const pending = row({ source: "pickapartva" });
    const published = row({ source: "pyp", todayPublished: true });

    expect(sourceSeverity(errored)).toBe(0);
    expect(sourceSeverity(rejected)).toBe(1);
    expect(sourceSeverity(paused)).toBe(2);
    expect(sourceSeverity(resuming)).toBe(3);
    expect(sourceSeverity(pending)).toBe(4);
    expect(sourceSeverity(published)).toBe(5);
  });
});
