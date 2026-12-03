import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createClient } from "@libsql/client";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { matchesKilleenPublication } from "~/lib/killeen-slice";
import { readKilleenPublication } from "./killeen-publication";
import release from "./killeen-slice-release.json";

test("a committed newer accepted run invalidates both sealed pages immediately", async () => {
  const client = createClient({ url: ":memory:" });
  try {
    await client.batch(
      [
        "CREATE TABLE yard_inventory (source TEXT, location_code TEXT, vehicle_count INTEGER, last_published_at INTEGER, updated_at INTEGER, PRIMARY KEY (source, location_code))",
        "CREATE TABLE yard_summary (source TEXT, location_code TEXT, content_hash TEXT, built_for INTEGER)",
        "CREATE TABLE yard_check (source TEXT, location_code TEXT, outcome TEXT, last_checked_at INTEGER, last_arrival_at INTEGER, PRIMARY KEY (source, location_code))",
        "CREATE TABLE source_control (source TEXT PRIMARY KEY, visibility TEXT)",
        "CREATE TABLE ingestion_run (id TEXT PRIMARY KEY, inventory_published_at INTEGER, commit_started_at INTEGER, inventory_outcome TEXT)",
        "CREATE TABLE ingestion_source_run (source TEXT, run_id TEXT, acceptance_status TEXT, started_at INTEGER, status TEXT, unique_vehicles INTEGER)",
        {
          sql: "INSERT INTO yard_inventory VALUES ('vinplus','killeen',?,?,?)",
          args: [
            release.legacy.count,
            release.legacy.yardPublishedAt,
            release.legacy.sourcePublishedAt,
          ],
        },
        {
          sql: "INSERT INTO yard_summary VALUES ('vinplus','killeen',?,?)",
          args: [release.legacy.summaryHash, release.legacy.sourcePublishedAt],
        },
        {
          sql: "INSERT INTO yard_check VALUES ('vinplus','killeen','fetched',?,NULL)",
          args: [release.legacy.checkedAt],
        },
        {
          sql: "INSERT INTO ingestion_run VALUES ('today',?,?,'published')",
          args: [release.legacy.sourcePublishedAt, release.legacy.checkedAt],
        },
        {
          sql: "INSERT INTO ingestion_source_run VALUES ('vinplus','today','accepted',?,'success',7635)",
          args: [release.legacy.yardPublishedAt],
        },
      ],
      "write",
    );
    const db = drizzle(client);
    const now = release.legacy.sourcePublishedAt + 24 * 3600 * 1000;
    const current = () => readKilleenPublication(db, now);
    expect(await current()).toMatchObject({
      ...release.legacy,
      lastArrivalAt: null,
      ordinaryRun: {
        runId: "today",
        startedAt: release.legacy.yardPublishedAt,
        commitStartedAt: release.legacy.checkedAt,
        sourceStatus: "success",
        inventoryOutcome: "published",
        count: 7635,
      },
    });

    await client.batch(
      [
        {
          sql: "INSERT INTO ingestion_run VALUES ('tomorrow',?,?,'published')",
          args: [now - 1, now - 4],
        },
        {
          sql: "INSERT INTO ingestion_source_run VALUES ('vinplus','tomorrow','pending',?,'success',7636)",
          args: [now - 5],
        },
      ],
      "write",
    );
    expect(
      matchesKilleenPublication(
        release.legacy,
        await current(),
        now,
        release.arrivalWindowEndsAt,
      ),
    ).toBe(true);

    await client.execute(
      "UPDATE ingestion_source_run SET acceptance_status='accepted' WHERE run_id='tomorrow'",
    );
    expect(
      matchesKilleenPublication(
        release.legacy,
        await current(),
        now,
        release.arrivalWindowEndsAt,
      ),
    ).toBe(false);

    await client.execute(
      "INSERT INTO source_control VALUES ('vinplus','hidden')",
    );
    expect(await current()).toBeNull();
  } finally {
    client.close();
  }
});

test("sealed Marketing documents and their public assets match the retained release", () => {
  const digest = (bytes: string | Buffer) =>
    createHash("sha256").update(bytes).digest("hex");
  for (const document of Object.values(release.documents)) {
    expect(digest(document.html)).toBe(document.sha256);
    expect(document.html).toContain('rel="canonical"');
    expect(document.html).toContain('type="application/ld+json"');
  }
  for (const [asset, expected] of Object.entries(release.assets)) {
    expect(
      digest(readFileSync(new URL(`../../public${asset}`, import.meta.url))),
    ).toBe(expected);
  }
});
