import { expect, test } from "bun:test";
import { deepStrictEqual } from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { readChesterfieldArchive } from "./archive.ts";
import {
  writeChesterfieldArchiveFixture,
  writeChesterfieldFixturePage,
} from "./archive-fixture.test-support.ts";

test("replays 703 independently specified donors from the native forms in all three yards", async () => {
  const root = await mkdtemp(join(tmpdir(), "chesterfield-archive-"));

  try {
    const fixture = await writeChesterfieldArchiveFixture(root);

    const { census, catalog, manifestSha256 } = await Effect.runPromise(
      readChesterfieldArchive(root),
    );

    expect(manifestSha256).toBe(fixture.manifestSha256);
    expect(catalog.queries).toHaveLength(2);
    expect(catalog.controls).toHaveLength(3);
    deepStrictEqual(census.vehicles, fixture.expectedVehicles);
    expect(census.recordsProcessed).toBe(703);
    expect(census.recordsRejected).toBe(0);
    expect(census.duplicateVehicles).toBe(0);
    expect(census.observedVins).toEqual([]);

    for (const [yard, count] of Object.entries(fixture.expectedYardCounts)) {
      expect(census.vehicles.filter((v) => v.locationCode === yard)).toHaveLength(count);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a correctly hashed inventory page still has to match its closed newest-car control", async () => {
  const root = await mkdtemp(join(tmpdir(), "chesterfield-control-"));

  try {
    const { manifest } = await writeChesterfieldArchiveFixture(root);
    const receipt = manifest.pages["298/5017"];

    const page = gunzipSync(
      await readFile(join(root, "native", receipt.sha256 + ".html.gz")),
    ).toString("utf8");

    const changed = page.replace("<td>Accord</td>", "<td>Accord EX</td>");
    expect(changed).not.toBe(page);
    manifest.pages["298/5017"] = await writeChesterfieldFixturePage(root, changed);
    await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
    const error = await Effect.runPromise(readChesterfieldArchive(root).pipe(Effect.flip));
    expect(error.message).toContain("newest-car control");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
