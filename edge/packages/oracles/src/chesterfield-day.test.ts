import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeChesterfieldArchiveFixture } from "../../crawlers/src/chesterfield/archive-fixture.test-support.ts";
import {
  baselineDay,
  combinedDay,
  journal,
  uuid,
  type Journal,
} from "./chesterfield-rate.test-support.ts";

const cli = fileURLToPath(new URL("./judge-chesterfield-day.ts", import.meta.url));
const start = Date.parse(combinedDay + "T00:00:00Z");
const acceptedAt = start + 40_500;
const legacyRunId = uuid(101);
const candidateRunId = uuid(102);

function sourceJournal(
  day: string,
  manifest: Awaited<ReturnType<typeof writeChesterfieldArchiveFixture>>["manifest"],
): Journal {
  const base = journal(day);
  const first = base.attempts[0];

  if (!first) throw Error("Missing synthetic Vercel source run.");
  const catalog = "/search-our-inventory-by-location";

  const documents = [
    ["GET", catalog, manifest.opening["298"]],
    ["GET", catalog, manifest.models["298"]],
    ["GET", "/newest-cars", manifest.newest],
    ["POST", catalog, manifest.pages["298/5017"]],
    ["POST", catalog, manifest.pages["298/5018"]],
  ] as const;

  const midnight = Date.parse(day + "T00:00:00Z");

  const attempts = [
    ...base.attempts,
    ...documents.map(([method, path, receipt], index) => {
      const url =
        "https://chesterfieldauto.com" + path + (path === catalog ? "?SelectedMake.Id=298" : "");

      const sentAtMs = midnight + 17_000 + index * 2_000;

      return {
        ...first,
        method,
        path,
        id: uuid((day === baselineDay ? 300 : 400) + index),
        ordinal: base.attempts.length + index,
        sentAtMs,
        finishedAtMs: sentAtMs + 100,
        urlSha256: createHash("sha256").update(url).digest("hex"),
        outcome: {
          kind: "response",
          status: 200,
          locationSha256: null,
          bodySha256: receipt.sha256,
        },
      } as const;
    }),
  ];

  return {
    ...base,
    attempts,
    writers: base.writers.map((w) =>
      w.stack === "vercel"
        ? {
            ...w,
            chargedAttempts: attempts.length,
            runs: w.runs.map((r) => ({ ...r, chargedAttempts: attempts.length })),
          }
        : w,
    ),
  };
}

async function fixture(root: string) {
  // The archive reference clock is independent of the physical source run.
  const native = await writeChesterfieldArchiveFixture(root, start + 3_600_000);
  const day = sourceJournal(combinedDay, native.manifest);

  const combined: Journal = {
    ...day,
    writers: day.writers.map((w) => ({
      ...w,
      runs: w.runs.map((r) =>
        w.stack === "vercel"
          ? { ...r, openedAtMs: start, closedAtMs: start + 40_000 }
          : { ...r, openedAtMs: start + 41_000, closedAtMs: start + 42_000 },
      ),
    })),
  };

  const ordinary = {
    source: "chesterfield",
    legacyRunId,
    acceptedAt,
    status: "accepted",
    vehicles: native.expectedVehicles,
    observedVins: [],
    recordsProcessed: 703,
    recordsRejected: 0,
    duplicateVehicles: 0,
  };

  return {
    ordinary,
    combined,
    baseline: sourceJournal(baselineDay, native.manifest),
    manifestSha256: native.manifestSha256,
  };
}

let root: string;
let data: Awaited<ReturnType<typeof fixture>>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "chesterfield-day-"));
  data = await fixture(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeInput(name: string, bytes: string) {
  await writeFile(join(root, name), bytes, { mode: 0o600 });

  return createHash("sha256").update(bytes).digest("hex");
}

async function seal(sourceClosedAt = start + 40_000) {
  return writeInput(
    "day-close.json",
    JSON.stringify({
      version: 1,
      source: "chesterfield",
      day: combinedDay,
      legacyRunId,
      candidateRunId,
      sourceStartedAt: start,
      sourceClosedAt,
      ordinaryAcceptedAt: acceptedAt,
      manifestSha256: data.manifestSha256,
      ordinarySha256: await writeInput("ordinary-publication.json", JSON.stringify(data.ordinary)),
      baselineJournalSha256: await writeInput(
        "baseline-journal.json",
        JSON.stringify(data.baseline),
      ),
      combinedJournalSha256: await writeInput(
        "combined-journal.json",
        JSON.stringify(data.combined),
      ),
    }),
  );
}

function run(pin: string, expectedExit: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, root, pin, join(root, "output.json"), ...args], {
    encoding: "utf8",
    timeout: 10_000,
    env: {},
  });

  expect({
    exit: result.status,
    diagnostics: result.status === expectedExit ? "" : result.stderr,
  }).toEqual({ exit: expectedExit, diagnostics: "" });

  return result;
}

async function absent() {
  expect(await Bun.file(join(root, "output.json")).exists()).toBe(false);
}

test("publishes the verified private day and retries identical bytes", async () => {
  const pin = await seal();
  const out = join(root, "output.json");
  run(pin, 0);
  const bytes = await readFile(out, "utf8");
  const output: unknown = JSON.parse(bytes);
  expect(output).toHaveProperty("status", "verified");
  expect(output).toHaveProperty("census.vehicles", data.ordinary.vehicles);
  expect(output).toHaveProperty("report.sealSha256", pin);
  expect(output).toHaveProperty("report.rate.verdict", "passed");
  expect(output).toHaveProperty("report.liveGateDays", 0);
  expect(output).toHaveProperty("report.accountingMatches", true);
  expect(output).toHaveProperty("report.sourceRunMatches", true);
  expect(output).toHaveProperty("report.expectedNativeResponses", 5);
  expect(output).toHaveProperty("report.missingNativeResponses", 0);
  expect(output).toHaveProperty("report.archiveConsumerRunMatches", true);
  expect(output).toHaveProperty("report.recordedConsumerAttempts", 0);
  const first = await lstat(out);
  expect(first.mode & 0o777).toBe(0o600);
  run(pin, 0);
  expect((await lstat(out)).ino).toBe(first.ino);
  expect(await readFile(out, "utf8")).toBe(bytes);
}, 15_000);

test("exports publication bytes bound to the verified source close", async () => {
  const pin = await seal();
  const path = join(root, "publish.json");
  const result = run(pin, 0, path);
  const bytes = await readFile(path);
  const report: unknown = JSON.parse(result.stdout);
  const staged: unknown = JSON.parse(bytes.toString("utf8"));
  expect(report).toHaveProperty(
    "publicationSha256",
    createHash("sha256").update(bytes).digest("hex"),
  );
  expect(staged).toHaveProperty("closureSha256", pin);
  expect(staged).toHaveProperty("startedAt", start);
  expect(staged).toHaveProperty("vehicles", data.ordinary.vehicles);
  expect(staged).toHaveProperty("presence", []);
  expect((await lstat(path)).mode & 0o777).toBe(0o600);
});

test("preserves a conflicting handoff", async () => {
  const pin = await seal();
  const out = join(root, "output.json");
  await writeFile(out, "existing handoff", { mode: 0o600 });
  run(pin, 1);
  expect(await readFile(out, "utf8")).toBe("existing handoff");
});

test("holds a changed ordinary vehicle field even when the VIN and yard counts agree", async () => {
  data.ordinary.vehicles = data.ordinary.vehicles.map((v, i) =>
    i === 0 ? { ...v, color: "Red" } : v,
  );
  const result = run(await seal(), 2);
  const report: unknown = JSON.parse(result.stdout);
  expect(report).toHaveProperty(
    "yards",
    expect.arrayContaining([
      expect.objectContaining({
        yard: "Richmond",
        ordinary: 235,
        candidate: 235,
        changed: 1,
        missing: 0,
        extra: 0,
      }),
    ]),
  );
  await absent();
});

test("rejects an ordinary publication changed after its trusted seal", async () => {
  const pin = await seal();
  await writeFile(join(root, "ordinary-publication.json"), "{}");
  expect(run(pin, 1).stderr).toContain("ordinary-publication.json");
  await absent();
});

test("holds a sealed journal that cannot identify one native page by its response digest", async () => {
  const last = data.combined.attempts.at(-1);

  if (!last || last.outcome.kind !== "response")
    throw Error("Expected the last recorded catalog response.");

  const wrong = {
    ...last.outcome,
    bodySha256: createHash("sha256").update("different response").digest("hex"),
  };

  data.combined = {
    ...data.combined,
    attempts: data.combined.attempts.map((r) => (r.id === last.id ? { ...r, outcome: wrong } : r)),
  };
  const report: unknown = JSON.parse(run(await seal(), 2).stdout);
  expect(report).toHaveProperty("rate.verdict", "passed");
  expect(report).toHaveProperty("expectedNativeResponses", 5);
  expect(report).toHaveProperty("missingNativeResponses", 1);
  expect(report).toHaveProperty("sourceRunMatches", false);
  await absent();
});

test("holds the day when the independent candidate writer is missing", async () => {
  data.combined = {
    ...data.combined,
    writers: data.combined.writers.filter((w) => w.stack === "vercel"),
  };
  const report: unknown = JSON.parse(run(await seal(), 2).stdout);
  expect(report).toHaveProperty("rate.verdict", "unproved");
  expect(report).toHaveProperty("archiveConsumerRunMatches", false);
  await absent();
});

test("holds a Vercel-only increase in catalog requests", async () => {
  const original = data.combined.attempts[0];

  if (!original) throw Error("Missing catalog fixture request.");

  const extra = {
    ...original,
    id: uuid(950),
    ordinal: data.combined.attempts.length,
    sentAtMs: start + 35_000,
    finishedAtMs: start + 35_100,
  };

  data.combined = {
    ...data.combined,
    attempts: [...data.combined.attempts, extra],
    writers: data.combined.writers.map((w) =>
      w.stack === "vercel"
        ? {
            ...w,
            chargedAttempts: w.chargedAttempts + 1,
            runs: w.runs.map((r) => ({ ...r, chargedAttempts: r.chargedAttempts + 1 })),
          }
        : w,
    ),
  };
  const report: unknown = JSON.parse(run(await seal(), 2).stdout);
  expect(report).toHaveProperty("rate.verdict", "increased");
  await absent();
});

test("holds an ordered source-close timestamp that differs from the journal", async () => {
  const report: unknown = JSON.parse(run(await seal(start + 39_999), 2).stdout);
  expect(report).toHaveProperty("rate.verdict", "passed");
  expect(report).toHaveProperty("sourceRunMatches", false);
  await absent();
});

test("holds a candidate that physically sent a request even at unchanged combined rate", async () => {
  const last = data.combined.attempts.find((r) => r.host === "vercel.com");

  if (!last) throw Error("Expected a photo-store request.");

  const transfer = {
    ...last,
    runId: candidateRunId,
    ordinal: 0,
    sentAtMs: start + 41_100,
    finishedAtMs: start + 41_200,
  };

  data.combined = {
    ...data.combined,
    attempts: [
      ...data.combined.attempts.flatMap((r) =>
        r.id === last.id ? [] : [r.ordinal > last.ordinal ? { ...r, ordinal: r.ordinal - 1 } : r],
      ),
      transfer,
    ],
    writers: data.combined.writers.map((w) => {
      const candidate = w.stack === "cloudflare";
      const chargedAttempts = candidate ? 1 : w.chargedAttempts - 1;

      return {
        ...w,
        chargedAttempts,
        runs: w.runs.map((r) => ({
          ...r,
          chargedAttempts,
          storeAttemptIds: candidate ? [last.id] : [],
        })),
      };
    }),
  };
  const report: unknown = JSON.parse(run(await seal(), 2).stdout);
  expect(report).toHaveProperty("rate.verdict", "passed");
  expect(report).toHaveProperty("archiveConsumerRunMatches", false);
  expect(report).toHaveProperty("recordedConsumerAttempts", 1);
  await absent();
});
