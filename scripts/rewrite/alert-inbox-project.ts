// Run only on the trusted host. The output contains aliases for every free-text
// field, recipient, search and vehicle URL. No raw match ever reaches the judge.
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { z } from "zod";
import { INGESTION_SOURCES } from "../../src/lib/ingestion-source";

const arrival = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("unknown") }),
  z.object({ kind: z.literal("seen"), date: z.string() }),
  z.object({ kind: z.literal("yard"), date: z.string() }),
]);
const vehicle = z.object({
  id: z.string(),
  source: z.enum(INGESTION_SOURCES),
  year: z.number().int().min(1800).max(2100),
  make: z.string(),
  model: z.string(),
  vin: z.string(),
  color: z.string(),
  stockNumber: z.string(),
  locationCode: z.string(),
  locationName: z.string(),
  locationCity: z.string(),
  state: z.string(),
  stateAbbr: z.string(),
  section: z.string(),
  row: z.string(),
  space: z.string(),
  imageUrl: z.string().nullable(),
  detailsUrl: z.string().nullable(),
  arrivalDate: arrival,
});
const archive = z.object({
  reference: z.literal("564e6ffc2515cf14820ade8c9c727e0bf88ec004"),
  recordedIntentMatches: z
    .array(
      z.object({
        channel: z.enum(["email", "discord"]),
        query: z.string(),
        match: z.object({
          count: z.number().int().positive(),
          previewVehicles: z.array(vehicle).max(10),
        }),
      }),
    )
    .min(1),
});

type Vehicle = z.infer<typeof vehicle>;

function publicVehicle(v: Vehicle, ordinal: number) {
  const field = (original: string, name: string) =>
    original ? name + ordinal : "";
  const when = v.arrivalDate;
  const valid =
    v.detailsUrl?.trim() &&
    URL.canParse(v.detailsUrl) &&
    /^https?:\/\//iu.test(v.detailsUrl);
  const date = when.kind === "unknown" ? null : new Date(when.date);

  if (date && !Number.isFinite(date.getTime()))
    throw Error("Invalid archived arrival date.");
  const arrivalDate =
    when.kind !== "unknown" && date
      ? {
          kind: when.kind,
          date: /^\d{4}-\d{2}-\d{2}$/u.test(when.date)
            ? date.toISOString().slice(0, 10)
            : date.toISOString(),
        }
      : { kind: "unknown" };

  return {
    id: "vehicle-" + ordinal,
    source: v.source,
    year: v.year,
    make: field(v.make, "Make"),
    model: field(v.model, "Model"),
    vin: field(v.vin.trim(), "VIN"),
    color: field(v.color, "Paint"),
    stockNumber: field(v.stockNumber, "Stock"),
    locationCode: field(v.locationCode, "Y"),
    locationName: field(v.locationName, "Yard"),
    locationCity: field(v.locationCity, "City"),
    state: field(v.state, "State"),
    stateAbbr: v.stateAbbr ? "AZ" : "",
    lat: 0,
    lng: 0,
    distance: null,
    section: field(v.section, "Section"),
    row: field(v.row, "Row"),
    space: field(v.space, "Space"),
    imageUrl: v.imageUrl
      ? "https://images.example.invalid/" + ordinal + ".jpg"
      : null,
    detailsUrl: valid
      ? "https://inventory.example.invalid/vehicle/(" +
        ordinal +
        ")?view=parts&src=fixture"
      : v.detailsUrl
        ? "invalid"
        : null,
    partsUrl: "",
    pricesUrl: "",
    arrivalDate,
  };
}

async function project() {
  const [path, out, expected] = process.argv.slice(2);
  if (!path || !out || !expected || !/^[a-f0-9]{64}$/u.test(expected))
    throw Error(
      "Pass the private alert archive, new output path, and independently recorded raw SHA-256.",
    );
  const raw = await Bun.file(path).bytes();
  if (createHash("sha256").update(raw).digest("hex") !== expected)
    throw Error("Raw archive digest differs.");
  const parsed = archive.safeParse(JSON.parse(new TextDecoder().decode(raw)));
  if (!parsed.success)
    throw Error("Archive failed the alert observation schema.");
  const ids = new Map<string, number>();
  const rows = parsed.data.recordedIntentMatches.map((r, i) => {
    if (r.match.count < r.match.previewVehicles.length)
      throw Error("Invalid archived preview count.");
    const vs = r.match.previewVehicles.map((v) => {
      const ordinal = ids.get(v.id) ?? ids.size + 1;
      ids.set(v.id, ordinal);
      return publicVehicle(v, ordinal);
    });
    return {
      channel: r.channel,
      ordinal: i,
      query: r.query ? "fixture vehicle" : "",
      match: { count: r.match.count, previewVehicles: vs },
    };
  });

  function group(
    key: string,
    channel: "email" | "discord",
    selected: readonly (typeof rows)[number][],
    hide: boolean,
  ) {
    const source = selected[0]?.match.previewVehicles[0]?.source;
    const intents = selected
      .map((r, i) => {
        // Search IDs were not archived. A deterministic pair exercises combining
        // independently recorded matches under one synthetic search identity.
        const n = i === 1 ? 0 : i;
        const id = "search-" + key + "-" + n;
        return {
          id: "intent-" + String(r.ordinal).padStart(5, "0"),
          payload: {
            searchId: id,
            searchName: "Saved Search " + n,
            query: r.query,
            searchUrl:
              "https://test-inbox.invalid/search?fixture=" +
              encodeURIComponent(id),
            match: r.match,
          },
        };
      })
      .reverse();
    return {
      channel,
      groupId: key,
      hiddenSources: hide && source ? [source] : [],
      intents,
    };
  }

  const cases = [];

  for (const channel of ["email", "discord"] as const) {
    const channelRows = rows.filter((r) => r.channel === channel);
    if (!channelRows.length)
      throw Error("Archive lacks a required alert channel.");
    for (let i = 0; i < channelRows.length; i += 12) {
      const chunk = channelRows.slice(i, i + 12);
      cases.push(group(channel + "-group-" + i, channel, chunk, i % 24 === 0));
    }
    cases.push(
      group(channel + "-single", channel, channelRows.slice(0, 1), false),
      group(channel + "-empty", channel, [], false),
    );
  }

  const result = {
    version: 1,
    reference: parsed.data.reference,
    rawSha256: expected,
    sourceMatches: rows.length,
    sourcePreviews: rows.reduce(
      (n, r) => n + r.match.previewVehicles.length,
      0,
    ),
    cases,
  };
  await writeFile(out, JSON.stringify(result), { mode: 0o600, flag: "wx" });
  console.log(
    JSON.stringify({
      sourceMatches: result.sourceMatches,
      sourcePreviews: result.sourcePreviews,
      cases: cases.length,
      rawSha256: expected,
    }),
  );
}

await project().catch(() => {
  console.error(
    "Alert archive projection failed. Check the archive digest, schema and unused output path.",
  );
  process.exitCode = 1;
});
