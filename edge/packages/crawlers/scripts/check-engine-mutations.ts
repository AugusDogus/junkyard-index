import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

interface EngineMutation {
  readonly id: string;
  readonly group: "uncaught-9" | "elsewhere-13" | "core-11" | "fresh-20";
  readonly file: string;
  readonly target: string;
  readonly replacement: string;
  readonly description: string;
}

const MUTATIONS: readonly EngineMutation[] = [
  // Group 1: 9 previously uncaught planted bugs from engine-review-3.md
  {
    id: "01-own-time-limit-treated-as-block",
    group: "uncaught-9",
    file: "runner-step.ts",
    target: 'if (first.kind === "wall-budget") return pauseOnWallBudget(ctx);',
    replacement:
      'if (first.kind === "wall-budget") return isolateFailedPage(ctx, "transport-blocked", "budget", "retry-later");',
    description: "Own chunk time limit treated as a yard transport block.",
  },
  {
    id: "02-kept-vin-also-published",
    group: "uncaught-9",
    file: "runner-finalize.ts",
    target: "if (c === null || publishedVins.has(c) || keptVins.has(c)) return false;",
    replacement: "if (c === null || keptVins.has(c)) return false;",
    description: "Kept VIN allowed to overlap with published VINs.",
  },
  {
    id: "03-slice-claimed-total-ignored",
    group: "uncaught-9",
    file: "runner-finalize.ts",
    target: "if (totalsError === null && slice.claimedTotal !== null) {",
    replacement: "if (false && totalsError === null && slice.claimedTotal !== null) {",
    description: "Readable slice claimed total check skipped.",
  },
  {
    id: "04-unconfirmed-empty-yard-accepted",
    group: "uncaught-9",
    file: "runner-step.ts",
    target: "        if (page.slice === undefined) yp.emptyUnconfirmed ||= emptyUnconfirmed;",
    replacement:
      "        if (page.slice === undefined && emptyUnconfirmed) yp.confirmedEmpty = true;",
    description: "Unconfirmed empty yard treated as confirmed-empty and accepted.",
  },
  {
    id: "05-failed-unsliced-page-forgotten",
    group: "uncaught-9",
    file: "runner-step.ts",
    target: "  if (page.yardCode !== undefined) {\n    blockYard(page.yardCode);",
    replacement: "  if (page.yardCode !== undefined) {\n    void blockYard;",
    description: "Failed unsliced yard page forgotten instead of blocking the yard.",
  },
  {
    id: "06-car-filed-in-wrong-yard",
    group: "uncaught-9",
    file: "runner-step.ts",
    target: ": vehicle.locationCode !== yard.code",
    replacement: ": false && vehicle.locationCode !== yard.code",
    description: "Car with mismatched locationCode accepted into wrong yard.",
  },
  {
    id: "07-car-published-twice",
    group: "uncaught-9",
    file: "runner-step.ts",
    target: "if (seen.has(canonicalVin)) {",
    replacement: "if (false && seen.has(canonicalVin)) {",
    description: "Duplicate VIN within opening pass published twice.",
  },
  {
    id: "08-page-lost-at-chunk-limit",
    group: "uncaught-9",
    file: "runner-step.ts",
    target: '  state.waiting.unshift(page);\n\n  return { kind: "continue-chunk" };',
    replacement: '  return { kind: "continue-chunk" };',
    description: "Page dropped instead of requeued on chunk wall-budget pause.",
  },
  {
    id: "09-prior-car-confirmed-despite-ymm-mismatch",
    group: "uncaught-9",
    file: "runner-finalize.ts",
    target: "match !== undefined && AuthoritativeRosterJoin.ymmAgrees(item, match)",
    replacement: "match !== undefined",
    description: "Prior car confirmed by stock even when year/make/model disagree.",
  },

  // Group 2: 13 previously caught-only-elsewhere planted bugs from engine-review-3.md
  {
    id: "10-unvisited-yard-accepted",
    group: "elsewhere-13",
    file: "runner-finalize.ts",
    target: "  if (yardPart === undefined || yardPart.pagesCompleted === 0) {",
    replacement: "  if (false && (yardPart === undefined || yardPart.pagesCompleted === 0)) {",
    description: "Unvisited yard not held at finalization.",
  },
  {
    id: "11-counts-compared-instead-of-vins",
    group: "elsewhere-13",
    file: "second-read.ts",
    target: "const turnover = removedVins.length + addedVins.length + changedVins.length;",
    replacement: "const turnover = Math.abs(openMap.size - closeMap.size);",
    description: "Second read compares total counts instead of VIN membership.",
  },
  {
    id: "12-opening-list-published",
    group: "elsewhere-13",
    file: "runner-finalize.ts",
    target: ": dedupeByVin([...closeCmp, ...failedOpening]),",
    replacement: ": dedupeByVin(opening),",
    description: "Full-yard second read publishes opening list instead of closing list.",
  },
  {
    id: "13-drift-never-holds",
    group: "elsewhere-13",
    file: "second-read.ts",
    target: "return turnover <= tolerance",
    replacement: "return true || turnover <= tolerance",
    description: "Second-read drift never holds the yard.",
  },
  {
    id: "14-roster-confirmed-cars-dropped",
    group: "elsewhere-13",
    file: "runner-finalize.ts",
    target: 'pageKey: "prior-roster-confirmed",',
    replacement: 'pageKey: "dropped-skip",',
    description: "Roster-confirmed cars dropped or miskeyed instead of published.",
  },
  {
    id: "15-thirty-percent-cap-removed",
    group: "elsewhere-13",
    file: "brand.ts",
    target: "if (e.unsettledShareRatio > e.maxUnsettledRatio) {",
    replacement: "if (false && e.unsettledShareRatio > e.maxUnsettledRatio) {",
    description: "30% unsettled cap disabled.",
  },
  {
    id: "16-slice-shortfall-ignored",
    group: "elsewhere-13",
    file: "runner-finalize.ts",
    target: "if (slice.claimedTotal === null || matched.length < slice.claimedTotal) {",
    replacement:
      "if (false && (slice.claimedTotal === null || matched.length < slice.claimedTotal)) {",
    description: "Unreadable slice shortfall / missing advertised count ignored.",
  },
  {
    id: "17-yard-total-ignored",
    group: "elsewhere-13",
    file: "runner-finalize.ts",
    target:
      "  if (totalsError === null && yardPart.claimedTotal !== null) {\n" +
      "    const err = SecondRead.claimedTotalDisagreement(openingAccounted, yardPart.claimedTotal);\n\n" +
      "    if (err !== null) totalsError = `${yard.code}: ${err}`;\n" +
      "  }\n\n" +
      "  if (totalsError === null && effectiveClaimedTotal !== null) {\n" +
      "    const err = SecondRead.claimedTotalDisagreement(totalAccounted, effectiveClaimedTotal);\n\n" +
      "    if (err !== null) totalsError = `${yard.code}: ${err}`;\n" +
      "  }",
    replacement: "  // Yard claimed total check disabled.",
    description: "Yard claimed total disagreement check disabled.",
  },
  {
    id: "18-next-pages-dropped",
    group: "elsewhere-13",
    file: "runner-step.ts",
    target: "for (const nextReq of outcome.next ?? []) {",
    replacement:
      "for (const nextReq of [] as typeof outcome.next extends readonly (infer T)[] | undefined ? T[] : never[]) {",
    description: "Pagination next pages silently dropped.",
  },
  {
    id: "19-lifetime-never-expires",
    group: "elsewhere-13",
    file: "runner.ts",
    target: 'if (t < progress.lifetimeExpiresAt && t >= progress.startedAt) return "ok";',
    replacement:
      'if (true || (t < progress.lifetimeExpiresAt && t >= progress.startedAt)) return "ok";',
    description: "24h/72h census lifetime never expires.",
  },
  {
    id: "20-page-lost-on-429",
    group: "elsewhere-13",
    file: "runner-step.ts",
    target:
      '      if (TransportFailure.$is("RateLimited")(first.failure)) {\n        state.waiting.unshift(page);',
    replacement: '      if (TransportFailure.$is("RateLimited")(first.failure)) {',
    description: "Page dropped instead of requeued on HTTP 429 Defer.",
  },
  {
    id: "21-every-yard-always-held",
    group: "elsewhere-13",
    file: "brand.ts",
    target: "  if (e.pagesCompleted <= 0) {",
    replacement:
      '  if (true) return { ok: false, reason: "no-pages-visited", detail: "always hold" };\n  if (e.pagesCompleted <= 0) {',
    description: "Liveness bug: engine holds every yard unconditionally.",
  },
  {
    id: "22-changed-fields-from-opening",
    group: "elsewhere-13",
    file: "second-read.ts",
    target: "    for (const e of closing) {",
    replacement:
      "    for (const e of opening) {\n      const v = e.vehicle.vin.toUpperCase();\n      if (!seen.has(v)) { seen.add(v); merged.push(e); }\n    }\n    for (const e of closing) {",
    description: "Bookend closing keeps opening fields instead of updated closing fields.",
  },

  // Group 3: 11 core Rule C & Review 3 planted bugs
  {
    id: "23-cross-yard-vin-conflict-ignored",
    group: "core-11",
    file: "brand.ts",
    target: "if (e.crossYardConflict) {",
    replacement: "if (false && e.crossYardConflict) {",
    description: "Cross-yard VIN conflict check skipped.",
  },
  {
    id: "24-kept-yard-cars-published",
    group: "core-11",
    file: "runner-finalize.ts",
    target: "      if (!attempt.ok) {\n        outcomesByCode.set(",
    replacement:
      "      if (!attempt.ok) {\n        acceptedEntries.push(...c.publishedEntries);\n        outcomesByCode.set(",
    description: "Held/kept yard cars leaked into published vehicleParts.",
  },
  {
    id: "25-cached-empty-accepted-as-fresh",
    group: "core-11",
    file: "runner-step.ts",
    target: "if (needsFresh(pageBody, outcome.cars?.length ?? 0)) {",
    replacement: "if (false && needsFresh(pageBody, outcome.cars?.length ?? 0)) {",
    description: "Stale or cached-empty page accepted without uncached retry.",
  },
  {
    id: "26-closing-slice-404-drops-cars",
    group: "core-11",
    file: "runner-finalize.ts",
    target: ": dedupeByVin([...closeCmp, ...failedOpening]),",
    replacement: ": dedupeByVin([...closeCmp]),",
    description: "Opening cars from closing-failed slice dropped.",
  },
  {
    id: "27-raw-vin-not-canonicalized",
    group: "core-11",
    file: "runner-step.ts",
    target: "vehicle.vin === canonicalVin ? vehicle : { ...vehicle, vin: canonicalVin };",
    replacement: "vehicle;",
    description: "Raw VIN with lowercase/whitespace published without canonicalization.",
  },
  {
    id: "28-blank-stock-matches-blank-stock",
    group: "core-11",
    file: "public.ts",
    target: "if (k.length === 0 || (rCounts.get(k) ?? 0) > 1 || (eCounts.get(k) ?? 0) > 1) {",
    replacement: "if (false && k.length === 0) {",
    description: "Blank or duplicate stocks matched in AuthoritativeRosterJoin.",
  },
  {
    id: "29-stale-directory-marked-done-on-requeue",
    group: "core-11",
    file: "runner-step.ts",
    target:
      'if (directive.kind === "next") {\n          recordReceipt(state, page, pageBody, 0, outcome.claimedTotal?.count ?? null, now());\n        }',
    replacement:
      "recordReceipt(state, page, pageBody, 0, outcome.claimedTotal?.count ?? null, now());",
    description: "Stale directory page marked done even when requeued for retry.",
  },
  {
    id: "30-retry-later-resets-lifetime",
    group: "core-11",
    file: "runner.ts",
    target:
      "startedAt: progress.startedAt,\n          lifetimeExpiresAt: progress.lifetimeExpiresAt,\n          retryLaterCount: nextRetries,",
    replacement:
      "startedAt: now(),\n          lifetimeExpiresAt: now() + limits.censusLifetimeMs,\n          retryLaterCount: 0,",
    description: "Permanent 403 RetryLater resets lifetime and retry counter infinitely.",
  },
  {
    id: "31-hanging-page-attempt-cap-removed",
    group: "core-11",
    file: "runner-step.ts",
    target: "if (attempts >= limits.maxAttemptsPerPage) {",
    replacement: "if (false && attempts >= limits.maxAttemptsPerPage) {",
    description: "Hanging page attempt cap removed so chunk loops indefinitely.",
  },
  {
    id: "32-discovered-zero-yards-completes",
    group: "core-11",
    file: "runner.ts",
    target: "if (allYards.length === 0) {",
    replacement: "if (false && allYards.length === 0) {",
    description: "Discovered source with zero yards allowed to complete.",
  },
  {
    id: "33-opening-total-mismatch-ignored-on-closing",
    group: "core-11",
    file: "runner-finalize.ts",
    target: "(yardPart.claimedTotal === null || openingAccounted === yardPart.claimedTotal) &&",
    replacement: "true &&",
    description: "Opening claimed total mismatch hidden by closing claimed total (Tear-found bug).",
  },

  // Group 4: 20 fresh planted bugs covering pre-live hardening items a through h
  {
    id: "34-slice-tolerance-proves-gone",
    group: "fresh-20",
    file: "runner-finalize.ts",
    target:
      "slice.claimedTotal !== null && unique + slice.rejectedOrBadRows === slice.claimedTotal;",
    replacement:
      "slice.claimedTotal !== null && SecondRead.claimedTotalDisagreement(unique + slice.rejectedOrBadRows, slice.claimedTotal) === null;",
    description:
      "Item a: tolerance proves unseen cars in short slices gone instead of keeping them.",
  },
  {
    id: "35-page-shortfall-tolerance-proves-gone",
    group: "fresh-20",
    file: "runner-finalize.ts",
    target: "!yardPart.pageTotalShortfall &&",
    replacement: "true &&",
    description: "Item a: page shortfall within tolerance proves unseen cars gone.",
  },
  {
    id: "36-missing-menu-slice-proves-gone",
    group: "fresh-20",
    file: "runner-finalize.ts",
    target: "} else if (yardPart.claimedTotal !== null || ctx.hasSourceTotal) {",
    replacement: "} else if (true) {",
    description:
      "Item b: part missing from tonight's menu proves its cars gone without yard total.",
  },
  {
    id: "37-missing-menu-slice-ignores-yard-total",
    group: "fresh-20",
    file: "runner-finalize.ts",
    target: "} else if (yardPart.claimedTotal !== null || ctx.hasSourceTotal) {",
    replacement: "} else if (false && (yardPart.claimedTotal !== null || ctx.hasSourceTotal)) {",
    description: "Item b: complete yard total agreeing without missing menu part is ignored.",
  },
  {
    id: "38-no-total-single-read-proves-gone",
    group: "fresh-20",
    file: "runner-finalize.ts",
    target: "if (yardPart.claimedTotal === null && !yardTwoReadProved && !ctx.hasSourceTotal) {",
    replacement: "if (false && yardPart.claimedTotal === null) {",
    description: "Item c: unsliced yard with no stated total proves cars gone on a single read.",
  },
  {
    id: "39-no-total-missing-last-page-proves-gone",
    group: "fresh-20",
    file: "runner-finalize.ts",
    target: "part.sawLastPage &&",
    replacement: "true &&",
    description:
      "Item c: no-total two reads prove cars gone without knowing opening reached last page.",
  },
  {
    id: "40-no-total-closing-missing-last-page-proves-gone",
    group: "fresh-20",
    file: "runner-finalize.ts",
    target: "part.sawLastPageClosing;",
    replacement: "true;",
    description:
      "Item c: no-total two reads prove cars gone without knowing closing reached last page.",
  },
  {
    id: "41-no-total-blank-closing-page-proves-gone",
    group: "fresh-20",
    file: "runner-step.ts",
    target: "if (closingBlank) state.closingFailedPageKeys.add(originPageKey(page.key));",
    replacement:
      "if (false && closingBlank) state.closingFailedPageKeys.add(originPageKey(page.key));",
    description: "Item c: blank closing page not recorded as failed, dropping opening cars.",
  },
  {
    id: "42-no-total-slice-single-read-proves-gone",
    group: "fresh-20",
    file: "runner-finalize.ts",
    target: "(yardPart.claimedTotal !== null || twoCompleteReadsAgreed(slice));",
    replacement: "true;",
    description: "Item c: slice with no stated total proves cars gone without two complete reads.",
  },
  {
    id: "43-unscoped-empty-page-ignored",
    group: "fresh-20",
    file: "runner-step.ts",
    target: "else if (page.yardCode === undefined && isCarPage) {",
    replacement: "else if (false && page.yardCode === undefined && isCarPage) {",
    description:
      "Item d: unscoped car page without yardCode ignored instead of covering all yards.",
  },
  {
    id: "44-unscoped-closing-page-dropped",
    group: "fresh-20",
    file: "runner-closing.ts",
    target: "(c) => c.yardCode === yard.code || c.yardCode === undefined,",
    replacement: "(c) => c.yardCode === yard.code,",
    description: "Item d: unscoped car pages dropped from closing selection.",
  },
  {
    id: "45-missing-prior-car-list-not-flagged",
    group: "fresh-20",
    file: "brand.ts",
    target: "priorCarListMissing: e.priorCarListMissing,",
    replacement: "priorCarListMissing: false,",
    description: "Item e: missing prior car list not surfaced on CompleteRead/AcceptedYard.",
  },
  {
    id: "46-missing-prior-car-list-still-proves-gone",
    group: "fresh-20",
    file: "runner-finalize.ts",
    target: "!ctx.hasPriorCarList || (priorCount > 0 && priorVehicles.length === 0);",
    replacement: "false;",
    description: "Item e: missing prior car list detection bypassed in finalization.",
  },
  {
    id: "47-roster-missing-year-rejected",
    group: "fresh-20",
    file: "public.ts",
    target: "const yearOk = roster.year === null || roster.year === prior.year;",
    replacement: "const yearOk = roster.year !== null && roster.year === prior.year;",
    description: "Item f: roster stock without VIN and missing year rejected instead of seen.",
  },
  {
    id: "48-roster-make-spelling-rejected",
    group: "fresh-20",
    file: "public.ts",
    target: "return yearOk && modelOk;",
    replacement: "return yearOk && modelOk && normToken(roster.make) === normToken(prior.make);",
    description: "Item f: roster stock without VIN and differing make spelling rejected.",
  },
  {
    id: "49-cross-day-cursor-reused",
    group: "fresh-20",
    file: "runner.ts",
    target: "if (unpacked.day !== input.day || input.cursor.day !== input.day) {",
    replacement: "if (false && unpacked.day !== input.day) {",
    description: "Item g: cursor from another day reused instead of discarded/re-read.",
  },
  {
    id: "50-cached-hit-without-age-accepted-as-fresh",
    group: "fresh-20",
    file: "public.ts",
    target: '(cf === "HIT" && cache.ageSeconds === null) ||',
    replacement: "false ||",
    description: "Item g: cached HIT without Age header accepted as fresh.",
  },
  {
    id: "51-multi-yard-total-copied-to-each-yard",
    group: "fresh-20",
    file: "runner-step.ts",
    target: 'if (outcome.claimedTotal?.scope === "yard" && page.yardCode !== undefined) {',
    replacement: 'if (outcome.claimedTotal?.scope === "yard") {',
    description:
      "Item h: combined total for two yards copied onto each yard instead of comparing sum.",
  },
  {
    id: "52-multi-model-shared-cars-hold-yard",
    group: "fresh-20",
    file: "runner-step.ts",
    target: "if (partKey !== YARD_PART_KEY && !seenInPart.has(canonicalVin)) {",
    replacement: "if (false && partKey !== YARD_PART_KEY && !seenInPart.has(canonicalVin)) {",
    description:
      "Item h: cars listed under 2 models dropped from second slice count and hold yard.",
  },
  {
    id: "53-truncated-replay-bundle-accepted",
    group: "fresh-20",
    file: "replay.ts",
    target: "if (truncatedFrame !== undefined) {",
    replacement: "if (false && truncatedFrame !== undefined) {",
    description: "Item h: replay bundle marked truncated accepted instead of rejected.",
  },
  {
    id: "54-bad-row-unmatched-stock-protects-all",
    group: "fresh-20",
    file: "runner-closing.ts",
    target:
      "// Tier 1 matched or unmatched: never fall through to protect everybody.\n      continue;",
    replacement: "// Mutated: falls through to Tier 3 and protects everybody!",
    description: "Bad-row rule: bad row with unmatched stock protects everybody instead of nobody.",
  },
  {
    id: "55-unusable-bad-row-protects-nobody",
    group: "fresh-20",
    file: "runner-closing.ts",
    target:
      "// Tier 3: no usable fields -> protects every unseen prior car in that part.\n    for (const pv of partPrior) {",
    replacement:
      "// Mutated: unusable bad row protects nobody!\n    for (const pv of [] as typeof partPrior) {",
    description:
      "Bad-row rule: unusable bad row protects nobody instead of everybody in that part.",
  },
];

// Mutation #14 needs a clean behavioral mutation that genuinely drops roster-confirmed cars.
const MUTATION_14_INDEX = MUTATIONS.findIndex((m) => m.id === "14-roster-confirmed-cars-dropped");

const EFFECTIVE_MUTATIONS: EngineMutation[] = MUTATIONS.map((m, idx) =>
  idx === MUTATION_14_INDEX
    ? {
        ...m,
        target: "if (match !== undefined && c !== null) {",
        replacement: "if (false && match !== undefined && c !== null) {",
      }
    : m,
);

const EDGE_ROOT = resolve(dirname(import.meta.filename), "../../..");
const CRAWLERS_ROOT = join(EDGE_ROOT, "packages/crawlers");

interface MutationOutcome {
  readonly id: string;
  readonly group: EngineMutation["group"];
  readonly caught: boolean;
  readonly caughtBy: "bun-test" | "tear" | "patch-error" | "survived";
  readonly durationMs: number;
  readonly detail: string;
}

function createIsolatedEdgeCopy(label: string) {
  const root = mkdtempSync(join(tmpdir(), `jyi-mut-${label}-`));
  const fakeEdge = join(root, "edge");
  const fakeCrawlers = join(fakeEdge, "packages/crawlers");

  mkdirSync(join(fakeEdge, "packages"), { recursive: true });
  symlinkSync(join(EDGE_ROOT, "node_modules"), join(fakeEdge, "node_modules"));
  symlinkSync(join(EDGE_ROOT, "package.json"), join(fakeEdge, "package.json"));
  symlinkSync(join(EDGE_ROOT, "tsconfig.json"), join(fakeEdge, "tsconfig.json"));
  symlinkSync(join(EDGE_ROOT, "packages/inventory"), join(fakeEdge, "packages/inventory"));
  mkdirSync(fakeCrawlers, { recursive: true });

  const crawlersNodeModules = join(CRAWLERS_ROOT, "node_modules");

  if (existsSync(crawlersNodeModules)) {
    symlinkSync(crawlersNodeModules, join(fakeCrawlers, "node_modules"));
  }

  cpSync(join(CRAWLERS_ROOT, "package.json"), join(fakeCrawlers, "package.json"));
  cpSync(join(CRAWLERS_ROOT, "src"), join(fakeCrawlers, "src"), { recursive: true });

  return { root, fakeEdge, fakeCrawlers };
}

const UNIT_TEST_FILES = [
  "packages/crawlers/src/engine/audit-regressions-a.test.ts",
  "packages/crawlers/src/engine/audit-regressions-b.test.ts",
  "packages/crawlers/src/engine/engine-primitives.test.ts",
  "packages/crawlers/src/engine/probes.test.ts",
  "packages/crawlers/src/engine/probes-b.test.ts",
  "packages/crawlers/src/engine/progress.test.ts",
  "packages/crawlers/src/engine/replay.test.ts",
  "packages/crawlers/src/engine/review3-regressions.test.ts",
  "packages/crawlers/src/engine/second-read.test.ts",
] as const;

const TEAR_ONLY = process.argv.includes("--tear-only");

const TEAR_RUNS_ARG = process.argv.find((a) => a.startsWith("--runs="));
const TEAR_RUNS = TEAR_RUNS_ARG !== undefined ? TEAR_RUNS_ARG.slice("--runs=".length) : "80";

const TEAR_SEED_ARG = process.argv.find((a) => a.startsWith("--seed="));
const TEAR_SEED = TEAR_SEED_ARG !== undefined ? TEAR_SEED_ARG.slice("--seed=".length) : "20261227";

const GROUP_ARG = process.argv.find((a) => a.startsWith("--group="));
const GROUP_FILTER = GROUP_ARG !== undefined ? GROUP_ARG.slice("--group=".length) : "all";

const SELECTED_MUTATIONS = EFFECTIVE_MUTATIONS.filter((m) => {
  if (GROUP_FILTER === "original-33") return m.group !== "fresh-20";

  if (GROUP_FILTER === "fresh-20") return m.group === "fresh-20";

  return true;
});

const TEAR_REPLAY_TOKENS = [
  "tpbt1_VFBCVAEBoR7Dtiuu3mUGAAAWAAAAAAAAFgAAAAAAABYAAAAAAAgWAAAAAAAAFgAAAAAABBYAAAAASD-zqg",
  "tpbt1_VFBCVAEBAxkeFdZKI4UIAAAWAAAAAAAAFgAAAAAAABYAAAAAAAMWAAAAAAAGFgAAAAAAABYAAAAAABIWAAAAAAAAAgAAAACJIbmk",
] as const;

const tearArgs = [
  "bunx",
  "tear",
  "test",
  "packages/crawlers/src/engine/engine.tear.ts",
  "--runs",
  TEAR_RUNS,
  "--seed",
  TEAR_SEED,
];

async function runTearSuite(cwd: string): Promise<{ readonly exit: number; readonly err: string }> {
  for (const token of TEAR_REPLAY_TOKENS) {
    const p = Bun.spawn(
      [
        "bunx",
        "tear",
        "test",
        "packages/crawlers/src/engine/engine.tear.ts",
        "--test",
        "crawler-engine-rule-c",
        "--replay",
        token,
      ],
      { cwd, stdout: "pipe", stderr: "pipe" },
    );

    const [exit, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);

    if (exit !== 0) return { exit, err };
  }

  const p = Bun.spawn(tearArgs, { cwd, stdout: "pipe", stderr: "pipe" });
  const [exit, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);

  return { exit, err };
}

async function verifyUnmutatedBaseline(): Promise<void> {
  const { root, fakeEdge } = createIsolatedEdgeCopy("baseline");

  try {
    if (!TEAR_ONLY) {
      const unitProc = Bun.spawn(["bun", "test", ...UNIT_TEST_FILES], {
        cwd: fakeEdge,
        stdout: "pipe",
        stderr: "pipe",
      });

      const [unitExit, unitOut, unitErr] = await Promise.all([
        unitProc.exited,
        new Response(unitProc.stdout).text(),
        new Response(unitProc.stderr).text(),
      ]);

      if (unitExit !== 0) {
        throw new Error(`Unmutated baseline unit tests failed:\n${unitOut}\n${unitErr}`);
      }
    }

    const { exit: tearExit, err: tearErr } = await runTearSuite(fakeEdge);

    if (tearExit !== 0) {
      throw new Error(`Unmutated baseline Tear model failed:\n${tearErr}`);
    }

    console.log(
      TEAR_ONLY
        ? `Baseline unmutated suite: PASS (Tear-only, --runs=${TEAR_RUNS}, --seed=${TEAR_SEED}, --group=${GROUP_FILTER})\n`
        : `Baseline unmutated suite: PASS (unit tests + Tear model, --runs=${TEAR_RUNS}, --seed=${TEAR_SEED}, --group=${GROUP_FILTER})\n`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function runSingleMutation(mut: EngineMutation): Promise<MutationOutcome> {
  const start = Date.now();
  const { root, fakeEdge, fakeCrawlers } = createIsolatedEdgeCopy(mut.id);

  try {
    const targetPath = join(fakeCrawlers, "src/engine", mut.file);
    const original = readFileSync(targetPath, "utf8");

    if (!original.includes(mut.target)) {
      return {
        id: mut.id,
        group: mut.group,
        caught: false,
        caughtBy: "patch-error",
        durationMs: Date.now() - start,
        detail: `Target snippet not found in ${mut.file}`,
      };
    }

    writeFileSync(targetPath, original.replace(mut.target, mut.replacement));

    if (!TEAR_ONLY) {
      const unitProc = Bun.spawn(["bun", "test", ...UNIT_TEST_FILES], {
        cwd: fakeEdge,
        stdout: "pipe",
        stderr: "pipe",
      });

      const [unitExit, unitErr] = await Promise.all([
        unitProc.exited,
        new Response(unitProc.stderr).text(),
      ]);

      if (unitExit !== 0) {
        if (unitErr.includes("Cannot find package") || unitErr.includes("SyntaxError")) {
          return {
            id: mut.id,
            group: mut.group,
            caught: false,
            caughtBy: "patch-error",
            durationMs: Date.now() - start,
            detail: `Patch broke compilation/imports:\n${unitErr.slice(0, 300)}`,
          };
        }

        return {
          id: mut.id,
          group: mut.group,
          caught: true,
          caughtBy: "bun-test",
          durationMs: Date.now() - start,
          detail: mut.description,
        };
      }
    }

    const { exit: tearExit, err: tearErr } = await runTearSuite(fakeEdge);

    if (tearExit !== 0) {
      if (tearErr.includes("Cannot find package") || tearErr.includes("SyntaxError")) {
        return {
          id: mut.id,
          group: mut.group,
          caught: false,
          caughtBy: "patch-error",
          durationMs: Date.now() - start,
          detail: `Patch broke compilation/imports:\n${tearErr.slice(0, 300)}`,
        };
      }

      return {
        id: mut.id,
        group: mut.group,
        caught: true,
        caughtBy: "tear",
        durationMs: Date.now() - start,
        detail: mut.description,
      };
    }

    return {
      id: mut.id,
      group: mut.group,
      caught: false,
      caughtBy: "survived",
      durationMs: Date.now() - start,
      detail: `SURVIVED: ${mut.description}`,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await verifyUnmutatedBaseline();
  const concurrency = Math.max(1, Number(process.env.MUTATION_CONCURRENCY ?? "6"));
  const queue = [...SELECTED_MUTATIONS];
  const results: MutationOutcome[] = [];
  const startedAt = Date.now();

  const workers = Array.from({ length: concurrency }, async () => {
    for (;;) {
      const next = queue.shift();

      if (next === undefined) break;
      const res = await runSingleMutation(next);
      results.push(res);
      const tag = res.caught ? `CAUGHT (${res.caughtBy})` : res.caughtBy.toUpperCase();
      console.log(
        `[${results.length}/${SELECTED_MUTATIONS.length}] ${tag.padEnd(18)} ${res.id} (${res.durationMs}ms)`,
      );
    }
  });

  await Promise.all(workers);
  results.sort((a, b) => a.id.localeCompare(b.id));

  const caught = results.filter((r) => r.caught);
  const missed = results.filter((r) => !r.caught);
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);

  console.log(`\nMutation summary: ${caught.length}/${results.length} caught in ${elapsedSec}s`);

  if (missed.length > 0) {
    console.error("\nUncaught or failed mutations:");

    for (const m of missed) console.error(`  - ${m.id}: ${m.detail}`);
    process.exit(1);
  }
}

await main();
