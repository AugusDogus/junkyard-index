// bun scripts/rewrite/hollander/dispatches.mjs <UTC day> <Vercel capture> [Cloudflare capture]
// Each capture needs its independently enumerated .manifest.json sidecar.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { HOLLANDER_YARDS } from "../../../edge/packages/crawlers/src/hollanderstores/yards.ts";
import { sha } from "./winning-links.mjs";

const dayMs = 86400000;
export function dispatches(day, captures) {
  const utc = Date.parse(day + "T00:00:00Z");
  assert.equal(new Date(utc).toISOString().slice(0, 10), day);
  const hosts = new Map(
    HOLLANDER_YARDS.map((y) => [
      new URL(y.websiteUrl).hostname,
      { yard: y.code, vercel: 0, cloudflare: 0, successful: 0, mislabeled: 0 },
    ]),
  );
  const byCode = new Map([...hosts.values()].map((y) => [y.yard, y]));
  const seen = new Set(),
    coverage = {};
  const upstream = { tenant: 0, vpic: 0, cache: 0, blob: 0, other: 0 };
  for (const { bytes, manifest } of captures) {
    const capture = JSON.parse(bytes),
      { stack, reports, from, until } = capture;
    assert.ok(["vercel", "cloudflare"].includes(stack) && !Object.hasOwn(coverage, stack));
    assert.equal(manifest.rawSha256, sha(bytes));
    assert.equal(manifest.version, 1);
    assert.equal(manifest.readPermission, "object-read-only");
    assert.match(manifest.manifestSha256, /^[a-f0-9]{64}$/);
    assert.ok(
      Number.isSafeInteger(manifest.firstListPages) &&
        manifest.firstListPages > 0 &&
        Number.isSafeInteger(manifest.secondListPages) &&
        manifest.secondListPages > 0,
    );
    assert.equal(manifest.prefix, "v1/" + stack + "/");
    assert.equal(manifest.from, from);
    assert.equal(manifest.until, until);
    assert.equal(manifest.objects, reports.length);
    assert.equal(manifest.matchedManifests, 2);
    assert.match(manifest.bucket, /^junkyard-index-rewrite-crawlreports-parallel-[a-z0-9]+$/);
    const start = Date.parse(from),
      stop = Date.parse(until);
    assert.ok(start <= utc && stop > utc && Date.parse(manifest.capturedAt) >= stop);
    coverage[stack] = { from, until, throughDeliveryWindow: stop >= utc + dayMs + 800000 };
    for (const { report, uploadedAt } of reports) {
      const uploaded = Date.parse(uploadedAt);
      assert.ok(
        uploaded >= start && uploaded < stop && report.stack === stack && !seen.has(report.id),
      );
      seen.add(report.id);
      for (const row of report.rows) {
        if (row.utcDay !== utc / dayMs || row.outcome.kind === "cached") continue;
        assert.ok(
          Number.isSafeInteger(row.count) &&
            row.count > 0 &&
            ["response", "unanswered"].includes(row.outcome.kind),
        );
        const yard = hosts.get(row.host);
        const label = byCode.get(row.yard);
        if (label && label !== yard) label.mislabeled += row.count;
        if (yard) {
          yard[stack] += row.count;
          if (
            report.source === "hollanderstores" &&
            stack === "vercel" &&
            row.yard === yard.yard &&
            row.transport === "http" &&
            row.outcome.kind === "response" &&
            row.outcome.status === 200 &&
            row.outcome.challenge === false
          )
            yard.successful += row.count;
        }
        if (report.source === "hollanderstores") {
          const category = yard
            ? "tenant"
            : row.host === "vpic.nhtsa.dot.gov"
              ? "vpic"
              : row.host.endsWith(".upstash.io")
                ? "cache"
                : row.host.endsWith(".blob.vercel-storage.com")
                  ? "blob"
                  : "other";
          upstream[category] += row.count;
        }
      }
    }
  }
  const closed =
    coverage.vercel?.throughDeliveryWindow && coverage.cloudflare?.throughDeliveryWindow;
  const yards = [...hosts.values()].map((y) => {
    const vercelPair = y.vercel === 2 && y.successful === 2;
    return {
      yard: y.yard,
      vercel: coverage.vercel ? y.vercel : null,
      cloudflare: coverage.cloudflare ? y.cloudflare : null,
      successful: coverage.vercel ? y.successful : null,
      reportedMislabeled: y.mislabeled,
      vercelObservedPair: coverage.vercel ? vercelPair : null,
      observedPair: closed ? vercelPair && y.cloudflare === 0 && y.mislabeled === 0 : null,
    };
  });
  // The R2 listing cannot see dropped reports, including those from a losing retry.
  return {
    day,
    coverage,
    upstream,
    yards,
    physicalCoverage: "requires independent producer delivery history",
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [day, ...paths] = process.argv.slice(2);
  assert.ok(day && paths.length >= 1 && paths.length <= 2);
  const captures = await Promise.all(
    paths.map(async (p) => ({
      bytes: await readFile(p),
      manifest: JSON.parse(await readFile(p + ".manifest.json")),
    })),
  );
  console.log(JSON.stringify(dispatches(day, captures)));
}
