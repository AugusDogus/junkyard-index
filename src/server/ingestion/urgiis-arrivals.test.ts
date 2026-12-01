import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";
import { z } from "zod";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import { UrgiisReplayArchive } from "./urgiis-replay-archive";
import { iisCards } from "./urgiis-catalog";
import { urgiisArrivalDate, urgiisArrivalsCoverage } from "./urgiis-arrivals";
import type { UrgiisEntry } from "./urgiis-traversal";

test("saved purchase dates remain distinct from entry dates and bound the arrivals window", async () => {
  const tenant = URGIIS_TENANTS.find((t) => t.code === "linders");
  if (!tenant) throw new Error("Missing Linder's qualification");
  const archive = await UrgiisReplayArchive.open(tenant.code);
  try {
    await archive.next();
    await archive.next();
    const response = await archive.next();
    if (!response || response.url !== tenant.origin + tenant.arrivalsPath)
      throw new Error("Missing saved arrivals");
    const records = iisCards(response.html, tenant, "arrivals").records;
    expect(records).toHaveLength(60);
    expect(records[0]?.purchaseDate).toBe("2026-11-14");
    expect(records[0]?.date).toBeNull();
    const entries: UrgiisEntry[] = [
      { kind: "arrivals", url: response.url, bytes: 1, records },
    ];
    expect(urgiisArrivalsCoverage(entries, { entries, acceptedAt: 0 })).toEqual(
      { kind: "overflow", reason: "newer-oldest" },
    );
    expect(
      urgiisArrivalsCoverage(entries, {
        entries,
        acceptedAt: Date.UTC(2026, 10, 16),
      }),
    ).toEqual({ kind: "usable" });
    expect(
      urgiisArrivalsCoverage(entries, {
        entries: [],
        acceptedAt: Date.UTC(2026, 10, 16),
      }),
    ).toEqual({ kind: "overflow", reason: "all-new" });
    const first = records[0];
    if (!first) throw new Error("Missing dated card");
    expect(
      urgiisArrivalDate({ ...first, purchaseDate: "2026-02-30" }),
    ).toBeNull();
  } finally {
    archive.close();
  }
});

test("Eagle's arrivals page without a listing is the plugin's empty window", () => {
  const tenant = URGIIS_TENANTS.find((t) => t.code === "eagle");
  if (!tenant) throw new Error("Missing Eagle qualification");
  const capture = z
    .object({ url: z.string(), capturedAt: z.string(), html: z.string() })
    .parse(
      JSON.parse(
        brotliDecompressSync(
          readFileSync(
            new URL(
              "./urgiis-test-fixtures/eagle-empty-arrivals.json.br",
              import.meta.url,
            ),
          ),
        ).toString(),
      ),
    );
  expect(capture.url).toBe(tenant.origin + tenant.arrivalsPath);
  const page = iisCards(capture.html, tenant, "arrivals");
  expect(page.records).toEqual([]);
  expect(page.nativeEmpty).toBe(true);
  // Without the plugin's inquiry modal the shortcode did not render at all.
  expect(() =>
    iisCards(
      capture.html.replace('id="inquireModal"', 'id="otherModal"'),
      tenant,
      "arrivals",
    ),
  ).toThrow("IIS donor cards missing or contradict explicit empty result");
  // A rendered listing with no cards is still a contradiction.
  expect(() =>
    iisCards(
      capture.html.replace(
        '<div class="modal fade" id="inquireModal"',
        '<div class="card-deck"></div><div class="modal fade" id="inquireModal"',
      ),
      tenant,
      "arrivals",
    ),
  ).toThrow("IIS donor cards missing or contradict explicit empty result");
});
