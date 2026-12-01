import assert from "node:assert/strict";
import test from "node:test";
import { auditHollanderQualification } from "./hollanderstores-qualification.mjs";

function setup() {
  const yards = ["alpha", "beta"].map((code, i) => ({
    code,
    tenant: String(7 + i),
    source: "hollanderstores",
    websiteUrl: "https://" + code + ".hollanderstores.com/",
  }));
  const tallies = yards.map(({ code }) => ({
    code,
    accepted: 1,
    rejected: 1,
    duplicates: 0,
    total: 2,
  }));
  const cohorts = [
    {
      count: 1,
      perYard: [tallies[0]],
      observedVins: ["synthetic-protected-A"],
    },
    {
      count: 2,
      perYard: tallies,
      observedVins: ["synthetic-protected-A", "synthetic-protected-B"],
    },
  ];
  const manifest = {
    yards: yards.map((y) => ({
      code: y.code,
      url: y.websiteUrl + "VehicleDealerSearch",
    })),
  };
  const pinnedYards = structuredClone(yards);
  const expected = {
    yards,
    accounting: {
      recordsProcessed: 4,
      recordsRejected: 2,
      duplicateVehicles: 0,
      recordsExcluded: 0,
    },
    acceptedYards: ["alpha", "beta"],
    count: 2,
    perYard: structuredClone(tallies),
    preserved: [],
    observedVins: [...cohorts[1].observedVins],
    vehicles: yards.map((y) => {
      const link = y.websiteUrl + "VehicleDealerShowParts/" + y.tenant + "/29";
      return {
        source: y.source,
        locationCode: y.code,
        detailsUrl: link,
        partsUrl: link,
      };
    }),
  };
  return {
    cohorts,
    manifest,
    expected,
    audit: () =>
      auditHollanderQualification(cohorts, expected, manifest, pinnedYards, 2),
  };
}

test("overlapping frozen qualifications record each physical yard once", () => {
  const result = setup().audit();
  assert.equal(result.differences, 0);
  assert.deepEqual(result.frozenTotals, {
    accepted: 2,
    rejected: 2,
    duplicates: 0,
    total: 4,
  });
  assert.equal(result.mandatoryProtectedVins, 2);
});

test("vehicle location and both native links must identify the publishing tenant", () => {
  for (const patch of [
    { locationCode: "beta" },
    { source: "other" },
    { detailsUrl: "https://example.invalid/private" },
    {
      partsUrl: "https://alpha.hollanderstores.com/VehicleDealerShowParts/8/29",
    },
    ...["8/29", "7/0", "7/29?x=y", "7/29#private", "7/29/30"].map((suffix) => {
      const href =
        "https://alpha.hollanderstores.com/VehicleDealerShowParts/" + suffix;
      return { detailsUrl: href, partsUrl: href };
    }),
  ]) {
    const { expected, audit } = setup();
    Object.assign(expected.vehicles[0], patch);
    const result = audit();
    assert.equal(result.invalidVehicleIdentities, 1);
    assert.ok(result.differences > 0);
    assert.doesNotMatch(JSON.stringify(result), /https:|synthetic-protected/);
  }
});

test("reconciles independent yard counts, publication partition, metadata and roster origin", () => {
  for (const mutate of [
    ({ expected }) => expected.perYard[0].duplicates++,
    ({ expected }) => expected.vehicles.pop(),
    ({ expected }) => expected.accounting.recordsProcessed++,
    ({ expected }) => {
      expected.yards[0].tenant = "99";
      expected.vehicles[0].detailsUrl =
        expected.yards[0].websiteUrl + "VehicleDealerShowParts/99/29";
      expected.vehicles[0].partsUrl = expected.vehicles[0].detailsUrl;
    },
    ({ expected }) => expected.acceptedYards.push("alpha"),
    ({ expected }) => expected.preserved.push({ code: "alpha" }),
    ({ expected }) => {
      expected.yards[0].websiteUrl = expected.yards[1].websiteUrl;
    },
    ({ manifest }) => {
      manifest.yards[0].url = manifest.yards[1].url;
    },
    ({ cohorts }) => {
      cohorts[0].perYard[0] = {
        ...cohorts[0].perYard[0],
        rejected: 5,
        total: 6,
      };
    },
  ]) {
    const input = setup();
    mutate(input);
    assert.ok(input.audit().differences > 0);
  }
});

test("a preserved yard holds the all-yard qualification and limits protected identity attribution", () => {
  const { expected, audit } = setup();
  expected.acceptedYards.pop();
  expected.preserved.push({ code: "beta" });
  expected.vehicles.pop();
  expected.perYard.pop();
  expected.count = 1;
  expected.observedVins.pop();
  const result = audit();
  assert.ok(result.differences > 0);
  assert.deepEqual(result.changedYards, ["beta"]);
  assert.equal(result.mandatoryProtectedVins, 1);
  assert.equal(result.missingMandatory, 0);
  assert.equal(result.extraObserved, 0);
  expected.observedVins.splice(0, 1, "unexpected-identity");
  assert.equal(audit().missingMandatory, 1);
  assert.equal(audit().extraObserved, 1);
});

test("only pinned yard codes can appear in the aggregate difference report", () => {
  const { manifest, audit } = setup();
  manifest.yards[0].code = "untrustedidentity";
  const result = audit();
  assert.ok(result.differences > 0);
  assert.doesNotMatch(JSON.stringify(result), /untrustedidentity/);
});
