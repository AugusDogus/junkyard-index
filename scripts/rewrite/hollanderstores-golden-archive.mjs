import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function instant(value) {
  const timestamp =
    typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) && timestamp >= Date.UTC(2000, 0)
    ? new Date(timestamp).toISOString()
    : null;
}

// Qualification batches used several HTTP log encodings. Select only the
// exact successful request for the configured native URL and named phase file.
function matchReceipt(rows, file, url) {
  const matching = rows.flatMap((entry, index) => {
    if (
      entry.status !== 200 ||
      entry.url !== url ||
      entry.file?.replace(/\.gz$/, "") !== file.replace(/\.gz$/, "")
    )
      return [];
    return [{ entry, index }];
  });
  if (matching.length !== 1) return null;
  const { entry, index } = matching[0];
  if ((entry.finalUrl ?? entry.final ?? url) !== url) return null;
  if (entry.method != null && entry.method !== "POST") return null;
  if (entry.body != null && entry.body !== "hdnChangeDisplay=card") return null;
  if (entry.data != null && entry.data.hdnChangeDisplay !== "card") return null;
  if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 1 || !/^[0-9a-f]{64}$/.test(entry.sha256))
    return null;
  return {
    index,
    bytes: entry.bytes,
    sha256: entry.sha256,
    recordedMethod: entry.method ?? null,
    recordedForm: entry.body ?? (entry.data ? new URLSearchParams(entry.data).toString() : null),
    capturedAt: instant(entry.capturedAt ?? entry.time),
    start: instant(entry.startedAt ?? entry.httpStarted ?? entry.started),
    end: instant(entry.completedAt ?? entry.ended ?? entry.finished),
  };
}

export async function describeArchive(root, yards, revision) {
  const groups = [
    "",
    ...(await readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name),
  ];
  const directories = await Promise.all(
    groups.sort().map(async (group) => {
      const names = new Set(await readdir(join(root, group)));
      const ledger = group ? "requests.json" : "manifest.json";
      if (!names.has(ledger)) return { group, names, rows: [], ledger };
      const log = JSON.parse(await readFile(join(root, group, ledger), "utf8"));
      return { group, names, rows: Array.isArray(log) ? log : log.responses, ledger };
    }),
  );
  const result = [];
  for (const { code, websiteUrl } of yards) {
    assert.match(code, /^[a-z0-9]+$/);
    const url = new URL("VehicleDealerSearch", websiteUrl).href;
    const sources = directories.filter(
      (d) => d.names.has(code + ".html.gz") || d.names.has(code + "-closing.html.gz"),
    );
    const src = sources.length === 1 ? sources[0] : null;
    const phase = (suffix) => {
      const file = code + suffix + ".html.gz";
      const receipt = src && src.names.has(file) && matchReceipt(src.rows, file, url);
      return receipt
        ? { ...receipt, file: join(src.group, file), ledger: join(src.group, src.ledger) }
        : null;
    };
    const opening = phase(""),
      closing = phase("-closing");
    const chronology =
      !opening || !closing
        ? "missing"
        : opening.start && closing.end && closing.end < opening.start
          ? "closing-file-fetched-first"
          : opening.end && closing.start && opening.end <= closing.start
            ? "opening-file-fetched-first"
            : "order-unverified";
    result.push({ code, url, opening, closing, chronology });
  }
  return { revision, mode: "card", yards: result };
}

export function requireArchive(manifest) {
  assert.equal(new Set(manifest.yards.map((y) => y.code)).size, manifest.yards.length);
  for (const { code, opening, closing } of manifest.yards) {
    if (!opening || !closing)
      throw new Error("Missing independent named HTTP receipt or body for " + code);
    if (opening.ledger === closing.ledger && opening.index === closing.index)
      throw new Error("Both phases refer to the same request for " + code);
  }
}

export async function rosterBytes(root, yard, receipt) {
  const limit = (yard === "strickerauto" ? 50 : 40) * 1024 * 1024;
  if (
    !receipt ||
    !Number.isSafeInteger(receipt.bytes) ||
    receipt.bytes < 1 ||
    receipt.bytes > limit
  )
    throw new Error("Unusable roster receipt for " + yard);
  const bytes = gunzipSync(await readFile(join(root, receipt.file)), {
    maxOutputLength: receipt.bytes,
  });
  if (bytes.length !== receipt.bytes || digest(bytes) !== receipt.sha256)
    throw new Error("Body differs from the pinned HTTP receipt for " + yard);
  return bytes;
}
