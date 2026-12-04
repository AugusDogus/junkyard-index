import { describe, expect, test } from "bun:test";
import type { KilleenDocument } from "~/lib/killeen-slice";
import {
  composeKilleenDocument,
  killeenNearbyDigest,
} from "./killeen-document-body";
import {
  killeenCanonical,
  killeenSha256,
  matchesNativeKilleenPublication,
  parseNativeDocumentProof,
  sameKilleenGeneration,
  type LegacyKilleenPublication,
  type NativeKilleenProof,
} from "./killeen-document-proof";
import release from "./killeen-slice-release.json";

const shellSha256 =
  "13eff574b1dc73fde7b9eab6621b990721e6c386608642b9cd87320f445abb2a";
const assets = [
  "public.CozDiqVv.css",
  "IoskeleyMono-Medium.BIFrFakf.woff2",
  "IoskeleyMono-Regular.BQBQpo9E.woff2",
  "yard-shell.astro_astro_type_script_index_0_lang.Da-t0yPx.js",
];
const currentNearby = release.nearby;
const staleCounts = [2317, 1113, 1502, 1030, 1754, 1305];
const nativeNearby = currentNearby.map((yard, index) => ({
  ...yard,
  count: staleCounts[index] ?? yard.count,
}));

function fixture(day: "first" | "second", page: KilleenDocument["page"]) {
  const startedAt = Date.UTC(2026, 11, day === "first" ? 3 : 4, 7);
  const checkedAt = startedAt + 3_600_000;
  const sourcePublishedAt = checkedAt + 50_000;
  const now = sourcePublishedAt + 70_000;
  const validUntil = Date.UTC(2026, 11, day === "first" ? 4 : 5, 20) + 1;
  const canonical = killeenCanonical(page);
  const html = `<!doctype html><html><head><link rel="canonical" href="https://junkyardindex.com${canonical}"><meta name="robots" content="index, follow">${assets.map((name) => `<link href="/_astro/${name}">`).join("")}</head><body><section aria-labelledby="nearby-title"><ul>${nativeNearby.map((yard) => `<li class="nearby"><a href="${yard.href}"><span class="mt-1 block">${yard.count.toLocaleString("en-US")} vehicles</span></a></li>`).join("")}</ul></section></body></html>`;
  const latest: NonNullable<LegacyKilleenPublication> = {
    count: 1532,
    summaryHash: "1532:abc",
    yardPublishedAt: checkedAt,
    checkedAt,
    sourcePublishedAt,
    lastArrivalAt: null,
    ordinaryRun: {
      runId: "run-" + day,
      startedAt,
      commitStartedAt: checkedAt,
      count: 7600,
      sourceStatus: "success",
      inventoryOutcome: "published",
    },
  };
  const proof: NativeKilleenProof = {
    version: 1,
    canonical,
    source: "vinplus",
    yard: "killeen",
    day: new Date(startedAt).toISOString().slice(0, 10),
    runId:
      day === "first"
        ? "b5dcfe2c-f355-4c11-8950-54eb43b1fac4"
        : "ea64f02a-881c-4636-8b29-ae1777670a9d",
    closureSha256: killeenSha256(day),
    sourceStartedAt: startedAt,
    checkedAt,
    sourcePublishedAt,
    committedAt: now - 1_000,
    directoryCommittedAt: now - 1_000,
    yardPublishedAt: checkedAt,
    accepted: 7600,
    observed: 7650,
    yardCount: 1532,
    yardObserved: 1560,
    summaryHash: latest.summaryHash,
    nearbySha256: killeenNearbyDigest(nativeNearby),
    lastArrivalAt: null,
    weeklyArrivals: 12,
    renderedAt: now - 100,
    validUntil,
    shellSha256,
    bodySha256: killeenSha256(html),
  };
  return { html, proof, latest, now, page };
}

describe("rolling Killeen documents", () => {
  test("both pages accept two independently derived ordinary publications", () => {
    for (const page of ["first", "second"] as const) {
      const first = fixture("first", page);
      const second = fixture("second", page);
      expect(
        matchesNativeKilleenPublication(
          first.proof,
          first.latest,
          page,
          first.now,
        ),
      ).toBe(true);
      expect(
        matchesNativeKilleenPublication(
          second.proof,
          second.latest,
          page,
          second.now,
        ),
      ).toBe(true);
      expect(
        matchesNativeKilleenPublication(
          first.proof,
          second.latest,
          page,
          second.now,
        ),
      ).toBe(false);
      expect(
        matchesNativeKilleenPublication(
          second.proof,
          first.latest,
          page,
          first.now,
        ),
      ).toBe(false);
    }
    const first = fixture("first", "first");
    const second = fixture("first", "second");
    const renewed = fixture("second", "second");
    expect(sameKilleenGeneration(first.proof, second.proof)).toBe(true);
    expect(sameKilleenGeneration(first.proof, renewed.proof)).toBe(false);
    expect(
      sameKilleenGeneration(first.proof, {
        ...second.proof,
        directoryCommittedAt: second.proof.directoryCommittedAt + 1,
      }),
    ).toBe(false);
    expect(
      sameKilleenGeneration(first.proof, {
        ...second.proof,
        weeklyArrivals: null,
      }),
    ).toBe(false);
  });

  test("the manually accepted release requires its pinned digest, clock and run", () => {
    const { proof, latest } = fixture("first", "first");
    const sourceStartedAt = release.legacy.checkedAt - 3_600_000;
    const asOf = release.native.acceptedAt + 1;
    const initial: NativeKilleenProof = {
      ...proof,
      day: new Date(sourceStartedAt).toISOString().slice(0, 10),
      sourceStartedAt,
      checkedAt: release.legacy.checkedAt,
      yardPublishedAt: release.legacy.yardPublishedAt,
      sourcePublishedAt: release.legacy.sourcePublishedAt,
      summaryHash: release.legacy.summaryHash,
      yardCount: release.legacy.count,
      closureSha256: release.native.receiptSha256,
      runId: release.native.runId,
      committedAt: release.native.acceptedAt,
      directoryCommittedAt: asOf,
      validUntil: release.legacy.checkedAt + 36 * 3_600_000 + 1,
      renderedAt: asOf,
    };
    const incumbent = {
      ...release.legacy,
      lastArrivalAt: null,
      ordinaryRun: {
        ...latest.ordinaryRun,
        startedAt: sourceStartedAt,
        commitStartedAt: release.legacy.checkedAt,
      },
    };
    expect(
      matchesNativeKilleenPublication(initial, incumbent, "first", asOf),
    ).toBe(true);
    expect(
      matchesNativeKilleenPublication(
        { ...initial, closureSha256: proof.closureSha256 },
        incumbent,
        "first",
        asOf,
      ),
    ).toBe(false);
  });

  test("rejects invalid native envelopes, generation, clocks and temporal boundaries", () => {
    const { proof, latest, page, now } = fixture("first", "first");
    const header = Buffer.from(JSON.stringify(proof)).toString("base64url");
    expect(parseNativeDocumentProof(header)).toEqual(proof);
    expect(parseNativeDocumentProof(header + "=")).toBeNull();
    expect(
      parseNativeDocumentProof(
        Buffer.from(JSON.stringify({ ...proof, source: "other" })).toString(
          "base64url",
        ),
      ),
    ).toBeNull();
    expect(matchesNativeKilleenPublication(proof, latest, "second", now)).toBe(
      false,
    );
    expect(
      matchesNativeKilleenPublication(proof, latest, page, proof.validUntil),
    ).toBe(false);
    expect(
      matchesNativeKilleenPublication(
        { ...proof, renderedAt: now + 1 },
        latest,
        page,
        now,
      ),
    ).toBe(false);
    expect(
      matchesNativeKilleenPublication(
        { ...proof, committedAt: proof.checkedAt - 1 },
        latest,
        page,
        now,
      ),
    ).toBe(false);
    expect(
      matchesNativeKilleenPublication(
        { ...proof, runId: release.native.runId },
        latest,
        page,
        now,
      ),
    ).toBe(false);
    expect(
      matchesNativeKilleenPublication(
        { ...proof, summaryHash: "1532:def" },
        latest,
        page,
        now,
      ),
    ).toBe(false);
  });

  test("copies only verified count labels and rejects an unverified nearby row or asset", () => {
    const { html, proof } = fixture("first", "first");
    const rendered = composeKilleenDocument(html, proof, currentNearby);
    expect(rendered).toBeDefined();
    for (const yard of currentNearby) {
      expect(rendered).toContain(
        yard.count.toLocaleString("en-US") + " vehicles",
      );
    }
    expect(rendered).not.toContain("1,305 vehicles");
    expect(rendered).toContain("/_astro/PublicLayout.yfiJm9Yo.css");
    const changedCity = currentNearby.map((yard) => ({
      ...yard,
      city: "Different",
    }));
    expect(composeKilleenDocument(html, proof, changedCity)).toBeNull();
    expect(
      composeKilleenDocument(html, proof, currentNearby.slice().reverse()),
    ).toBeNull();
    expect(
      composeKilleenDocument(html + "tampered", proof, currentNearby),
    ).toBeNull();
    const unapproved = html.replace(
      "/_astro/public.CozDiqVv.css",
      "/_astro/new.css",
    );
    expect(
      composeKilleenDocument(
        unapproved,
        { ...proof, bodySha256: killeenSha256(unapproved) },
        currentNearby,
      ),
    ).toBeNull();
  });
});
