import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const cohortNames = [
  "batch-2",
  "stricker",
  "west-plains",
  "east",
  "mid-states",
  "sweep",
  "paradise",
];
const fields = ["accepted", "rejected", "duplicates", "total"];
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

export function loadHollanderQualifications(fixtureRoot) {
  return Promise.all(
    cohortNames.map((name) =>
      readJson(join(fixtureRoot, name, "qualification.json")),
    ),
  );
}

const sameTally = (left, right) =>
  fields.every((field) => left?.[field] === right?.[field]);

export async function loadHollanderYards(fixtureRoot) {
  const registry = resolve(
    fixtureRoot,
    "..",
    "hollanderstores-yard-metadata.ts",
  );
  return (await import(pathToFileURL(registry).href)).HOLLANDERSTORES_YARDS;
}

export function auditHollanderQualification(
  cohorts,
  expected,
  manifest,
  pinnedYards,
  yardCount = 63,
) {
  const pinned = new Map(pinnedYards.map((yard) => [yard.code, yard]));
  const roster = new Map(manifest.yards.map((yard) => [yard.code, yard]));
  const changed = new Set();
  let differences = 0;
  const differ = (code) => {
    differences++;
    if (pinned.has(code)) changed.add(code);
  };
  if (
    pinned.size !== yardCount ||
    pinnedYards.length !== yardCount ||
    roster.size !== yardCount ||
    manifest.yards.length !== yardCount
  )
    differ();

  const frozen = new Map();
  for (const cohort of cohorts) {
    const seen = new Set();
    let accepted = 0;
    for (const tally of cohort.perYard) {
      if (
        !roster.has(tally.code) ||
        seen.has(tally.code) ||
        !fields.every((f) => Number.isSafeInteger(tally[f]) && tally[f] >= 0) ||
        tally.total !== tally.accepted + tally.rejected + tally.duplicates ||
        (frozen.has(tally.code) && !sameTally(tally, frozen.get(tally.code)))
      )
        differ(tally.code);
      seen.add(tally.code);
      frozen.set(tally.code, tally);
      accepted += tally.accepted;
    }
    if (cohort.count !== accepted) differ();
  }

  function byCode(rows, codeOf) {
    const map = new Map();
    for (const row of rows) {
      const code = codeOf(row);
      if (!roster.has(code) || map.has(code)) differ(code);
      map.set(code, row);
    }
    return map;
  }
  const metadata = byCode(expected.yards, (yard) => yard.code);
  const publishing = byCode(expected.acceptedYards, (code) => code);
  const preserved = byCode(expected.preserved, (yard) => yard.code);
  const tallies = byCode(expected.perYard, (tally) => tally.code);
  const published = new Map();
  let invalidVehicleIdentities = 0;
  for (const vehicle of expected.vehicles) {
    const code = vehicle.locationCode;
    const yard = pinned.get(code);
    const origin = "https://" + code + ".hollanderstores.com";
    const prefix = origin + "/VehicleDealerShowParts/" + yard?.tenant + "/";
    const href = vehicle.detailsUrl;
    if (
      !publishing.has(code) ||
      !yard ||
      vehicle.source !== "hollanderstores" ||
      typeof href !== "string" ||
      !href.startsWith(prefix) ||
      !/^[1-9][0-9]*$/.test(href.slice(prefix.length)) ||
      vehicle.partsUrl !== href
    ) {
      invalidVehicleIdentities++;
      differ(code);
    }
    published.set(code, (published.get(code) ?? 0) + 1);
  }

  for (const [code, receipt] of roster) {
    const yard = metadata.get(code),
      original = pinned.get(code),
      baseline = frozen.get(code);
    const home = "https://" + code + ".hollanderstores.com/";
    if (
      !yard ||
      !baseline ||
      !original ||
      yard.tenant !== original.tenant ||
      yard.websiteUrl !== original.websiteUrl ||
      yard.source !== original.source ||
      yard.source !== "hollanderstores" ||
      !/^[0-9]+$/.test(yard.tenant) ||
      yard.websiteUrl !== home ||
      receipt.url !== home + "VehicleDealerSearch"
    )
      differ(code);
    if (publishing.has(code) === preserved.has(code)) differ(code);
    // The independent frozen counts cover all accepted rows at these yards.
    // A preserved yard may legitimately omit its tally, but its missing publication is visible.
    if (
      !baseline ||
      !sameTally(baseline, tallies.get(code)) ||
      (published.get(code) ?? 0) !== baseline.accepted ||
      !publishing.has(code)
    )
      differ(code);
  }
  if (expected.count !== expected.vehicles.length) differ();
  const frozenTotals = Object.fromEntries(
    fields.map((f) => [
      f,
      [...frozen.values()].reduce((sum, y) => sum + y[f], 0),
    ]),
  );
  if (
    preserved.size === 0 &&
    (expected.accounting?.recordsProcessed !== frozenTotals.total ||
      expected.accounting?.recordsRejected !== frozenTotals.rejected ||
      expected.accounting?.duplicateVehicles !== frozenTotals.duplicates ||
      expected.accounting?.recordsExcluded !== 0)
  )
    differ();
  const frozenVins = new Set(cohorts.flatMap((c) => c.observedVins));
  const observed = new Set(expected.observedVins);
  // Cohort VIN lists carry no per-yard attribution. With a preserved yard, only
  // cohorts made entirely of publishing yards supply mandatory protected VINs.
  const mandatory = new Set(
    cohorts
      .filter((c) => c.perYard.every((y) => publishing.has(y.code)))
      .flatMap((c) => c.observedVins),
  );
  const missingMandatory = [...mandatory].filter(
    (v) => !observed.has(v),
  ).length;
  const extraObserved = [...observed].filter((v) => !frozenVins.has(v)).length;
  differences +=
    missingMandatory +
    extraObserved +
    expected.observedVins.length -
    observed.size;
  return {
    cohorts: cohorts.length,
    physicalYards: roster.size,
    publishingYards: publishing.size,
    preservedYards: preserved.size,
    frozenTotals,
    vehicles: expected.vehicles.length,
    invalidVehicleIdentities,
    frozenProtectedVins: frozenVins.size,
    mandatoryProtectedVins: mandatory.size,
    observedProtectedVins: observed.size,
    missingMandatory,
    extraObserved,
    differences,
    changedYards: [...changed].sort(),
  };
}

if (import.meta.main) {
  try {
    const [fixtures, golden] = process.argv.slice(2);
    const receipt = await readJson(join(golden, "receipt.json"));
    const verified = async (name) => {
      const bytes = await readFile(join(golden, name + ".json"));
      if (createHash("sha256").update(bytes).digest("hex") !== receipt[name])
        throw Error("Changed qualification inputs.");
      return JSON.parse(bytes);
    };
    const result = auditHollanderQualification(
      await loadHollanderQualifications(fixtures),
      await verified("expected"),
      await verified("manifest"),
      await loadHollanderYards(fixtures),
    );
    console.log(JSON.stringify(result));
    if (result.differences) process.exitCode = 2;
  } catch {
    console.error(
      "Could not read the complete private Hollander qualification and golden inputs.",
    );
    process.exitCode = 1;
  }
}
