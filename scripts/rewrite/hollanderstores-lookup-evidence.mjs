import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";

const endpoint =
  "https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/";
const limit = 4 * 1024 * 1024;
const sha = (body) => createHash("sha256").update(body).digest("hex");

function make(value) {
  if (value !== null && typeof value !== "string")
    throw Error("Invalid make in captured decode.");
  const text = value?.trim();
  return text && !/^(?:unknown|none|other|n\/?a|null|0+)$/i.test(text)
    ? text
    : null;
}

function requestedVins(row) {
  if (typeof row.body === "string" || row.data !== undefined) {
    const form = new URLSearchParams(row.body ?? row.data);
    if (form.get("format") !== "json" || !form.get("data"))
      throw Error("Invalid recorded batch form.");
    return form.get("data").split(";");
  }
  if (row.vins !== undefined && !Array.isArray(row.vins))
    throw Error("Invalid recorded batch membership.");
  return row.vins ?? null;
}

export function readDecodeReceipt(row, bytes) {
  if (
    row.url !== endpoint ||
    (row.finalUrl ?? row.final ?? row.url) !== endpoint ||
    row.status !== 200 ||
    (row.method !== undefined && row.method !== "POST") ||
    !Number.isSafeInteger(row.bytes) ||
    row.bytes < 1 ||
    row.bytes > limit ||
    row.bytes !== bytes.length ||
    sha(bytes) !== row.sha256
  ) {
    throw Error(
      "The decoder response differs from its origin, status, bytes or digest.",
    );
  }
  const response = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(bytes),
  );
  if (
    !Array.isArray(response.Results) ||
    response.Count !== response.Results.length ||
    response.Count < 1 ||
    response.Count > 50
  )
    throw Error("Decoder response has an invalid count.");
  const values = new Map();
  for (const item of response.Results) {
    if (
      typeof item.ErrorCode !== "string" ||
      typeof item.VIN !== "string" ||
      !/^[A-HJ-NPR-Z0-9]{17}$/.test(item.VIN) ||
      values.has(item.VIN)
    )
      throw Error("Duplicate or invalid VIN in captured batch.");
    values.set(item.VIN, make(item.Make));
  }
  const requested = requestedVins(row);
  if (
    requested &&
    (new Set(requested).size !== values.size ||
      requested.length !== values.size ||
      requested.some((vin) => !values.has(vin)))
  )
    throw Error("Recorded request and returned VIN membership disagree.");
  return { values, requested };
}

export async function collectDecodeReceipts(fixtureRoot) {
  const records = new Map();
  let batches = 0;
  let batchesWithMembership = 0;
  let rows = 0;
  let bytes = 0;
  for (const cohort of await readdir(fixtureRoot, { withFileTypes: true })) {
    if (!cohort.isDirectory()) continue;
    const path = join(fixtureRoot, cohort.name);
    const files = new Set(await readdir(path));
    if (!files.has("requests.json")) continue;
    const ledger = JSON.parse(
      await readFile(join(path, "requests.json"), "utf8"),
    );
    const opened = new Set();
    for (const row of ledger) {
      if (row.url !== endpoint) continue;
      if (
        typeof row.file !== "string" ||
        !/^[a-zA-Z0-9_-]+\.json(?:\.gz)?$/.test(row.file)
      )
        throw Error("Unsafe archived batch filename.");
      const name = files.has(row.file) ? row.file : row.file + ".gz";
      if (opened.has(name))
        throw Error("Multiple ledger entries share one response file.");
      opened.add(name);
      const raw = await readFile(join(path, name));
      const body = name.endsWith(".gz")
        ? gunzipSync(raw, { maxOutputLength: limit })
        : raw;
      const decoded = readDecodeReceipt(row, body);
      batches++;
      if (decoded.requested) batchesWithMembership++;
      rows += decoded.values.size;
      bytes += body.length;
      for (const [vin, value] of decoded.values) {
        const set = records.get(vin) ?? new Set();
        set.add(value);
        records.set(vin, set);
      }
    }
  }
  return { batches, batchesWithMembership, rows, bytes, records };
}

export function auditUsedMakes(needed, audit, captures) {
  let rawMatched = 0;
  let normalizedAuditOnly = 0;
  let missing = 0;
  let conflicts = 0;
  let negative = 0;
  for (const [vin, expected] of Object.entries(needed)) {
    const raw = captures.records.get(vin);
    if (expected === null) negative++;
    if (raw) {
      if (raw.size === 1 && raw.has(expected)) rawMatched++;
      else conflicts++;
    } else if (Object.hasOwn(audit, vin)) {
      if (make(audit[vin].Make) === expected) normalizedAuditOnly++;
      else conflicts++;
    } else missing++;
  }
  return {
    recordedHttpBatches: captures.batches,
    batchesWithMembership: captures.batchesWithMembership,
    recordedRows: captures.rows,
    recordedUniqueVins: captures.records.size,
    recordedBodyBytes: captures.bytes,
    usedMakes: Object.keys(needed).length,
    negative,
    rawMatched,
    normalizedAuditOnly,
    missing,
    conflicts,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const [root, golden] = process.argv.slice(2);
    const receipt = JSON.parse(
      await readFile(join(golden, "receipt.json"), "utf8"),
    );
    const bytes = await readFile(join(golden, "makes.json"));
    if (sha(bytes) !== receipt.makes) throw Error("Changed lookup oracle.");
    const audit = JSON.parse(
      gunzipSync(await readFile(join(root, "vpic-audit.json.gz")), {
        maxOutputLength: limit,
      }),
    );
    const report = auditUsedMakes(
      JSON.parse(bytes),
      audit,
      await collectDecodeReceipts(root),
    );
    console.log(JSON.stringify(report));
    if (report.missing || report.conflicts) process.exitCode = 2;
  } catch {
    console.error(
      "Could not verify the Hollander lookup evidence. Inspect the pinned response files and the golden receipt.",
    );
    process.exitCode = 1;
  }
}
