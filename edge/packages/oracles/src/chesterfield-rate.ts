import { isDeepStrictEqual } from "node:util";
import { Effect, Schema } from "effect";

const yards = ["Richmond", "Fort Lee", "Southside"] as const;
const Yard = Schema.Literals(yards);
const isYard = Schema.is(Yard);
const Stack = Schema.Literals(["vercel", "cloudflare"]);
const Id = Schema.String.check(Schema.isUUID(4), Schema.isPattern(/^[a-f0-9-]+$/));
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const Time = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));

const Host = Schema.String.check(
  Schema.isMaxLength(253),
  Schema.isPattern(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
  ),
);

const Attempt = Schema.Struct({
  id: Id,
  runId: Id,
  ordinal: Schema.Natural,
  utcDay: Day,
  host: Host,
  method: Schema.Literals(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]),
  path: Schema.Literals(["/search-our-inventory-by-location", "/newest-cars", "other"]),
  urlSha256: Digest,
  redirectFrom: Schema.NullOr(Id),
  sentAtMs: Schema.NullOr(Time),
  finishedAtMs: Schema.NullOr(Time),
  outcome: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("unanswered") }),
    Schema.Struct({
      kind: Schema.Literal("response"),
      status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
      locationSha256: Schema.NullOr(Digest),
      bodySha256: Schema.optionalKey(Digest),
    }),
  ]),
});

type Attempt = typeof Attempt.Type;

const Run = Schema.Struct({
  id: Id,
  openedAtMs: Time,
  closedAtMs: Schema.NullOr(Time),
  chargedAttempts: Schema.Natural,
  // Original signed image URLs and native donor rows come from the run's source archive.
  donors: Schema.Array(
    Schema.Struct({ urlSha256: Digest, yard: Yard, stock: Schema.NonEmptyString }),
  ),
  // IDs issued by the photo store at its own dispatch boundary.
  storeAttemptIds: Schema.Array(Id),
});

// Each source-owned writer seals its entire UTC day, including idle runs and all
// charged attempts, independently of the exported attempt rows.
export const ChesterfieldRateJournal = Schema.Struct({
  source: Schema.Literal("chesterfield"),
  utcDay: Day,
  writers: Schema.Array(
    Schema.Struct({
      stack: Stack,
      fromMs: Time,
      untilMs: Time,
      closedAtMs: Schema.NullOr(Time),
      chargedAttempts: Schema.Natural,
      runs: Schema.Array(Run),
    }),
  ),
  attempts: Schema.Array(Attempt),
});

type Journal = typeof ChesterfieldRateJournal.Type;

export const decodeChesterfieldRateJournal = Schema.decodeUnknownEffect(ChesterfieldRateJournal, {
  onExcessProperty: "error",
});

const catalog = "chesterfieldauto.com";
const photos = "api.yardsmartapp.com";
const storage = "cap-uploads-production.s3.amazonaws.com";
const dayMs = 86_400_000;

type Scope = typeof Yard.Type | "operator" | "projectStorage" | "unknown";

type Donor = (typeof Run.Type.donors)[number];

function tally() {
  const intervals: Array<readonly [number, number]> = [];

  return {
    count: 0,
    unanswered: 0,
    httpErrors: 0,
    redirects: 0,
    missingIntervals: 0,
    intervals,
  };
}

type Tally = ReturnType<typeof tally>;

function charge(group: Tally, row: Attempt) {
  group.count++;

  if (row.outcome.kind === "unanswered") group.unanswered++;
  else if (row.outcome.status >= 400) group.httpErrors++;
  else if (row.outcome.status >= 300 && row.outcome.status < 400) group.redirects++;

  if (row.sentAtMs === null || row.finishedAtMs === null) group.missingIntervals++;
  else group.intervals.push([row.sentAtMs, row.finishedAtMs]);
}

function metrics(group: Tally) {
  const { intervals, ...counts } = group;
  intervals.sort(([a, endA], [b, endB]) => a - b || endA - endB);
  let minimumStartGapMs: number | null = null;
  let minimumIdleGapMs: number | null = null;
  let previousStart: number | undefined;
  let latestEnd: number | undefined;

  for (const [start, end] of intervals) {
    if (previousStart !== undefined && latestEnd !== undefined) {
      minimumStartGapMs = Math.min(minimumStartGapMs ?? Infinity, start - previousStart);
      minimumIdleGapMs = Math.min(minimumIdleGapMs ?? Infinity, start - latestEnd);
    }

    previousStart = start;
    latestEnd = Math.max(latestEnd ?? end, end);
  }

  return {
    ...counts,
    observedIntervals: intervals.length,
    minimumStartGapMs: counts.missingIntervals ? null : minimumStartGapMs,
    minimumIdleGapMs: counts.missingIntervals ? null : minimumIdleGapMs,
  };
}

function sourceScope(
  row: Attempt,
  donors: ReadonlyMap<string, Donor>,
  scoped: ReadonlyMap<string, Scope>,
  rows: ReadonlyMap<string, Attempt>,
  storeAttemptIds: ReadonlySet<string>,
): Scope {
  if (
    storeAttemptIds.has(row.id) &&
    (row.host === "vercel.com" || row.host.endsWith(".blob.vercel-storage.com"))
  )
    return "projectStorage";

  if (row.redirectFrom !== null) {
    const parent = rows.get(row.redirectFrom);
    const scope = scoped.get(row.redirectFrom);

    if (
      parent?.outcome.kind === "response" &&
      [301, 302, 303, 307, 308].includes(parent.outcome.status) &&
      parent.runId === row.runId &&
      parent.ordinal < row.ordinal &&
      (row.sentAtMs === null ||
        parent.finishedAtMs === null ||
        parent.finishedAtMs <= row.sentAtMs) &&
      parent.outcome.locationSha256 === row.urlSha256 &&
      row.method === "GET" &&
      (row.host === photos || row.host === storage) &&
      scope &&
      isYard(scope)
    )
      return scope;

    return "unknown";
  }

  if (
    row.host === catalog &&
    ((row.path === "/search-our-inventory-by-location" &&
      (row.method === "GET" || row.method === "POST")) ||
      (row.path === "/newest-cars" && row.method === "GET"))
  )
    return "operator";

  if (row.host === photos && row.method === "GET")
    return donors.get(row.urlSha256)?.yard ?? "unknown";

  return "unknown";
}

function summarize(
  journal: Journal,
  stacks: readonly (typeof Stack.Type)[],
  knownDonors: Map<string, Donor>,
) {
  const failures = new Set<string>();
  const start = Date.parse(journal.utcDay + "T00:00:00.000Z");
  const end = start + dayMs;

  if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== journal.utcDay)
    failures.add("Invalid UTC day.");

  const writers = new Set(journal.writers.map((writer) => writer.stack));

  if (journal.writers.length !== stacks.length || !stacks.every((stack) => writers.has(stack)))
    failures.add("Missing or duplicate daily writer seal.");

  const rows = new Map<string, Attempt>();
  const byRun = new Map<string, Attempt[]>();

  for (const row of journal.attempts) {
    const previous = rows.get(row.id);

    if (previous) {
      if (!isDeepStrictEqual(previous, row)) failures.add("Conflicting physical attempt ID.");
      continue;
    }

    rows.set(row.id, row);
    const batch = byRun.get(row.runId) ?? [];
    batch.push(row);
    byRun.set(row.runId, batch);

    if (
      row.utcDay !== journal.utcDay ||
      (row.sentAtMs !== null && (row.sentAtMs < start || row.sentAtMs >= end))
    )
      failures.add("Physical dispatch is outside the sealed UTC day.");
  }

  const runIds: { stack: typeof Stack.Type; id: string }[] = [];
  const seenRuns = new Set<string>();
  const scoped = new Map<string, Scope>();

  for (const writer of journal.writers) {
    if (
      writer.fromMs !== start ||
      writer.untilMs !== end ||
      writer.closedAtMs === null ||
      writer.closedAtMs < end
    )
      failures.add("Writer did not close the complete UTC day.");

    let charged = 0;

    for (const run of writer.runs) {
      runIds.push({ stack: writer.stack, id: run.id });

      if (seenRuns.has(run.id)) failures.add("Run belongs to multiple seals.");
      seenRuns.add(run.id);

      if (
        run.openedAtMs < start ||
        run.openedAtMs >= end ||
        run.closedAtMs === null ||
        run.closedAtMs < run.openedAtMs ||
        run.closedAtMs > end
      )
        failures.add("Run lacks a complete close within the sealed UTC day.");

      const batch = byRun.get(run.id) ?? [];
      charged += batch.length;

      if (batch.length !== run.chargedAttempts)
        failures.add("Run charged count differs from physical attempts.");

      const donors = new Map<string, Donor>();

      for (const donor of run.donors) {
        const previous = knownDonors.get(donor.urlSha256);

        if (previous && !isDeepStrictEqual(previous, donor))
          failures.add("Conflicting native photo owner.");
        donors.set(donor.urlSha256, donor);
        knownDonors.set(donor.urlSha256, donor);
      }

      batch.sort((a, b) => a.ordinal - b.ordinal);
      const storeAttemptIds = new Set(run.storeAttemptIds);

      for (const id of storeAttemptIds) {
        if (rows.get(id)?.runId !== run.id)
          failures.add("Photo store receipt lacks its physical attempt.");
      }

      let previousDispatch: number | undefined;

      for (const [index, row] of batch.entries()) {
        if (index !== row.ordinal)
          failures.add("Physical attempt ordinal is duplicated or missing.");

        if (row.sentAtMs !== null) {
          if (previousDispatch !== undefined && row.sentAtMs < previousDispatch)
            failures.add("Physical dispatch order conflicts with its ordinal.");
          previousDispatch = row.sentAtMs;
        }

        if (
          (row.sentAtMs !== null && row.sentAtMs < run.openedAtMs) ||
          (run.closedAtMs !== null && row.sentAtMs !== null && row.sentAtMs > run.closedAtMs) ||
          (row.finishedAtMs !== null &&
            (row.sentAtMs === null ||
              row.finishedAtMs < row.sentAtMs ||
              (run.closedAtMs !== null && row.finishedAtMs > run.closedAtMs)))
        )
          failures.add("Attempt interval falls outside its closed run.");

        const scope = sourceScope(row, donors, scoped, rows, storeAttemptIds);

        if (storeAttemptIds.has(row.id) && scope !== "projectStorage")
          failures.add("Photo store receipt conflicts with its destination.");
        scoped.set(row.id, scope);
      }
    }

    if (charged !== writer.chargedAttempts)
      failures.add("Daily charged count differs from physical attempts.");
  }

  if (byRun.size && [...byRun.keys()].some((id) => !seenRuns.has(id)))
    failures.add("Physical attempt has no source-owned run seal.");

  const totals = tally();
  const native = tally();
  const hosts = new Map<string, Tally>();
  const scopes = new Map<Scope, Tally>();
  const hostScopes = new Map<string, Tally>();

  for (const row of rows.values()) {
    const scope = scoped.get(row.id) ?? "unknown";
    charge(totals, row);

    if (scope !== "projectStorage") charge(native, row);

    function record<K>(groups: Map<K, Tally>, key: K) {
      const group = groups.get(key) ?? tally();
      charge(group, row);
      groups.set(key, group);
    }

    record(hosts, row.host);
    record(scopes, scope);
    record(hostScopes, row.host + "/" + scope);
  }

  return { totals, native, hosts, scopes, hostScopes, rows, runIds, failures };
}

export function judgeChesterfieldRate(baseline: Journal, combined: Journal) {
  return Effect.sync(() => {
    const knownDonors = new Map<string, Donor>();
    const old = summarize(baseline, ["vercel"], knownDonors);
    const actual = summarize(combined, ["vercel", "cloudflare"], knownDonors);
    const failures = new Set([...old.failures, ...actual.failures]);
    const increases: string[] = [];

    if (baseline.utcDay >= combined.utcDay)
      failures.add("Baseline must precede the combined UTC day.");

    if (!old.totals.count || !actual.totals.count) failures.add("Missing physical source traffic.");

    if (
      !actual.runIds.some((run) => run.stack === "vercel") ||
      !actual.runIds.some((run) => run.stack === "cloudflare")
    )
      failures.add("Combined day lacks a run from each stack.");
    const baselineIds = new Set(old.runIds.map((run) => run.id));

    if (actual.runIds.some((run) => baselineIds.has(run.id)))
      failures.add("Run ID reused across UTC days.");

    for (const id of actual.rows.keys()) {
      if (old.rows.has(id)) failures.add("Physical attempt ID reused across UTC days.");
    }

    if (old.scopes.has("unknown") || actual.scopes.has("unknown"))
      failures.add("Unattributed physical attempts leave each yard unproved.");

    function compare(name: string, before = tally(), now = tally()) {
      const baseline = metrics(before);
      const actual = metrics(now);

      if (actual.count > baseline.count) increases.push(name + " daily requests increased.");

      if (baseline.missingIntervals || actual.missingIntervals)
        failures.add(name + " lacks original dispatch intervals.");

      if (
        (actual.minimumStartGapMs !== null &&
          baseline.minimumStartGapMs !== null &&
          actual.minimumStartGapMs < baseline.minimumStartGapMs) ||
        (actual.minimumIdleGapMs !== null &&
          baseline.minimumIdleGapMs !== null &&
          actual.minimumIdleGapMs < baseline.minimumIdleGapMs)
      )
        increases.push(name + " dispatch spacing decreased.");

      return { name, baseline, actual };
    }

    const yardCounts = yards.map((yard) => {
      if (!old.scopes.has(yard)) failures.add(yard + " has no native baseline donor attribution.");

      return compare(yard, old.scopes.get(yard), actual.scopes.get(yard));
    });

    function compareGroups(left: Map<string, Tally>, right: Map<string, Tally>) {
      return [...new Set([...left.keys(), ...right.keys()])]
        .sort()
        .map((name) => compare(name, left.get(name), right.get(name)));
    }

    const hosts = compareGroups(old.hosts, actual.hosts);
    const hostScopes = compareGroups(old.hostScopes, actual.hostScopes);
    const native = compare("all native requests", old.native, actual.native);
    const shared = compare("operator", old.scopes.get("operator"), actual.scopes.get("operator"));

    const projectStorage = compare(
      "projectStorage",
      old.scopes.get("projectStorage"),
      actual.scopes.get("projectStorage"),
    );

    const unknown = compare("unknown", old.scopes.get("unknown"), actual.scopes.get("unknown"));
    // Project storage and native providers have independent pacing. Their joint count reconciles the whole day.
    const totals = { baseline: metrics(old.totals), actual: metrics(actual.totals) };
    const verdict = failures.size ? "unproved" : increases.length ? "increased" : "passed";

    return {
      baselineDay: baseline.utcDay,
      combinedDay: combined.utcDay,
      baselineRunIds: old.runIds,
      combinedRunIds: actual.runIds,
      hosts,
      hostScopes,
      yards: yardCounts,
      native,
      shared,
      projectStorage,
      unknown,
      totals,
      failures: [...failures, ...increases],
      verdict,
      liveGateDays: 0,
    };
  });
}
