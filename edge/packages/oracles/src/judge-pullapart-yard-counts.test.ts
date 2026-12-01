import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { judgeYardCounts } from "./judge-pullapart-yard-counts.ts";
import { yardCodes } from "./pullapart-yard-evidence.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const day = "2026-11-30";
const at = Date.parse(day + "T10:00:00Z");
const source = "pullapart";
const runId = "legacy-test";
const digest = hash("candidate closure");
const nativeId = "pullapart-live-" + day;

const vinRow = (vin: string, locationCode = "3") => ({
  source,
  vin,
  locationCode,
  missingSinceAt: vin === "VIN1" ? at - 1 : null,
  missingRunCount: vin === "VIN1" ? 1 : 0,
});

const rosterCounts = (rows: readonly ReturnType<typeof vinRow>[]) =>
  Object.fromEntries(
    yardCodes.map((code) => [code, rows.filter((r) => r.locationCode === code).length]),
  );

function fixture() {
  const old = Array.from({ length: 100 }, (_, i) => vinRow("VIN" + i));

  const header = {
    source,
    database: "turso",
    latestRunId: runId,
    closureSha256: null,
    publishedAt: at,
    capturedAt: at + 100,
    acceptedVehicles: 99,
    visibleByYard: rosterCounts(old),
  };

  const candidateHeader = {
    ...header,
    database: "planetscale",
    latestRunId: nativeId,
    closureSha256: digest,
  };

  const legacy = {
    run: {
      id: runId,
      source,
      status: "success",
      inventory_outcome: "published",
      started_at: at - 100,
      inventory_published_at: at,
    },
    sourceRun: {
      id: runId + ":pullapart",
      run_id: runId,
      source,
      status: "success",
      acceptance_status: "accepted",
      unique_vehicles: 99,
    },
    checks: yardCodes.map((location_code) => ({
      source,
      location_code,
      outcome: "fetched",
      reported_run_id: runId,
      last_checked_run_id: runId,
    })),
  };

  const native = {
    runId: nativeId,
    day,
    startedAt: at - 50,
    rosterDigest: hash("roster"),
    digest,
    committedAt: at,
    accepted: 99,
    observed: 99,
    yards: 35,
  };

  return { old, candidate: [...old], header, candidateHeader, legacy, native };
}

const serialize = (rows: readonly object[]) =>
  rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

async function archive(directory: string, f: ReturnType<typeof fixture>) {
  const turso = serialize([f.header, ...f.old]);
  const planetscale = serialize([f.candidateHeader, ...f.candidate]);

  const vercel = JSON.stringify(f.legacy),
    worker = JSON.stringify(f.native);

  const manifest = JSON.stringify({
    version: 1,
    source,
    day,
    tursoSnapshot: hash(turso),
    tursoPublication: hash(vercel),
    planetscaleSnapshot: hash(planetscale),
    planetscalePublication: hash(worker),
  });

  for (const [name, body] of Object.entries({
    "manifest.json": manifest,
    "turso.ndjson": turso,
    "planetscale.ndjson": planetscale,
    "turso-publication.json": vercel,
    "planetscale-publication.json": worker,
  }))
    await writeFile(join(directory, name), body);

  return hash(manifest);
}

function withArchive<A>(task: (dir: string, f: ReturnType<typeof fixture>) => Promise<A>) {
  return mkdtemp(join(tmpdir(), "pullapart-yard-")).then(async (dir) => {
    try {
      return await task(dir, fixture());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("compares all visible VINs including retained absences and privately identifies count-preserving swaps", () =>
  withArchive(async (dir, f) => {
    f.candidate[1] = vinRow("REPLACEMENT");
    const output = join(dir, "diff.json");

    const report = await Effect.runPromise(
      judgeYardCounts("live", dir, await archive(dir, f), output),
    );

    expect(report.yards).toHaveLength(35);
    expect(report.yards[0]).toEqual({
      code: "3",
      legacy: 100,
      candidate: 100,
      countDelta: 0,
      missing: 1,
      extra: 1,
      withinOnePercent: true,
    });
    expect(report.pairedLiveDays).toBe(1);
    expect(report.passingLiveDays).toBe(1);
    expect(JSON.stringify(report)).not.toContain("REPLACEMENT");
    expect(await readFile(output, "utf8")).toContain(
      '"missingVins":["VIN1"],"extraVins":["REPLACEMENT"]',
    );
    expect((await stat(output)).mode & 0o777).toBe(0o600);
  }));

test("passes exactly 1%, holds above 1% or additions to an empty yard, and returns a nonzero CLI status", () =>
  withArchive(async (dir, f) => {
    f.candidate.pop();
    f.candidateHeader.visibleByYard = rosterCounts(f.candidate);

    const one = await Effect.runPromise(
      judgeYardCounts("live", dir, await archive(dir, f), join(dir, "one.json")),
    );

    expect(one.overOnePercent).toBe(0);
    f.candidate.pop();
    f.candidate.push(vinRow("NEW", "4"));
    f.candidateHeader.visibleByYard = rosterCounts(f.candidate);

    const proc = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "judge-pullapart-yard-counts.ts"),
        "live",
        dir,
        await archive(dir, f),
        join(dir, "held.json"),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );

    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(2);
    expect(output).toContain('"overOnePercent":2');
    expect(output).toContain('"passingLiveDays":0');
    expect(output).not.toContain('"NEW"');
  }));

const cases: readonly (readonly [string, (f: ReturnType<typeof fixture>) => void])[] = [
  [
    "duplicate VIN across yards",
    (f) => {
      f.candidate.push(vinRow("VIN1", "4"));
      f.candidateHeader.visibleByYard = rosterCounts(f.candidate);
    },
  ],
  [
    "missing roster member",
    (f) => {
      delete f.header.visibleByYard["43"];
    },
  ],
  [
    "foreign roster member",
    (f) => {
      f.header.visibleByYard["99"] = 0;
    },
  ],
  [
    "missing retained VIN row",
    (f) => {
      f.old.splice(1, 1);
    },
  ],
  [
    "aggregate without raw VIN rows",
    (f) => {
      f.candidate = [];
    },
  ],
  [
    "foreign source row",
    (f) => {
      f.candidate.push({ ...vinRow("X"), source: "other" });
    },
  ],
  [
    "missing fetched yard",
    (f) => {
      f.legacy.checks.pop();
    },
  ],
  [
    "foreign fetched run",
    (f) => {
      const y = f.legacy.checks[0];

      if (y) y.last_checked_run_id = "another";
    },
  ],
  [
    "unaccepted source",
    (f) => {
      f.legacy.sourceRun.acceptance_status = "pending";
    },
  ],
  [
    "different accepted UTC day",
    (f) => {
      f.native.day = "2026-12-01";
    },
  ],
  [
    "mismatched closure digest",
    (f) => {
      f.native.digest = hash("another");
    },
  ],
  [
    "mismatched source count",
    (f) => {
      f.legacy.sourceRun.unique_vehicles = 123;
    },
  ],
  [
    "archive presented as live",
    (f) => {
      f.native.runId = f.candidateHeader.latestRunId = "pullapart-archive-" + day;
    },
  ],
  [
    "wrong database",
    (f) => {
      f.candidateHeader.database = "turso";
    },
  ],
  [
    "stale snapshot",
    (f) => {
      f.header.capturedAt = at - 1;
    },
  ],
];

for (const [description, change] of cases)
  test("rejects " + description, () =>
    withArchive(async (dir, f) => {
      change(f);

      const result = await Effect.runPromise(
        judgeYardCounts("live", dir, await archive(dir, f), join(dir, "diff.json")).pipe(
          Effect.result,
        ),
      );

      expect(result._tag).toBe("Failure");
    }),
  );

test("rejects changed raw bytes and an independently pinned manifest mismatch", () =>
  withArchive(async (dir, f) => {
    const pin = await archive(dir, f);
    await writeFile(join(dir, "planetscale.ndjson"), "corrupt");

    for (const seal of [pin, hash("another manifest")]) {
      const result = await Effect.runPromise(
        judgeYardCounts("live", dir, seal, join(dir, "diff.json")).pipe(Effect.result),
      );

      expect(result._tag).toBe("Failure");
    }
  }));
