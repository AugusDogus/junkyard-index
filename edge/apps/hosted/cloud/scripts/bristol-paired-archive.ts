import { BristolManifest } from "@junkyard-index/crawlers/bristol-archive";
import { Effect, Schema } from "effect";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { pairResponse, PairedFixture } from "./bristol-paired-receipts.ts";

const readManifest = async (archive: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(BristolManifest))(
    await Bun.file(join(archive, "manifest.json")).text(),
  );

export async function writePairedFixture(archive: string, output: string) {
  const rows = await readManifest(archive);
  // The archive does not attest a transport clock or egress identity. These are simulated.
  const day = "2026-11-15";
  const startedAt = Date.parse(day + "T00:00:00Z");
  const run = { day, startedAt, vercelRun: crypto.randomUUID(), workerRun: "bristol-" + day };

  const fixture = Schema.decodeUnknownSync(PairedFixture)({
    run,
    observations: rows.map((r, i) => ({
      ...run,
      ordinal: i,
      attempt: crypto.randomUUID(),
      physicalSender: "cloudflare",
      capacity: "paired",
      url: r.url,
      finalUrl: r.url,
      status: 200,
      mime: "text/html",
      redirected: false,
      partial: false,
      challenged: false,
      dispatchedAt: startedAt + i * 2600,
      completedAt: startedAt + i * 2600 + 100,
      bytes: r.bytes,
      sha256: r.sha256,
    })),
  });

  await writeFile(output + ".run.json", JSON.stringify(run), { flag: "wx", mode: 0o600 });
  await writeFile(output, JSON.stringify(fixture), { flag: "wx", mode: 0o600 });
}

export async function openPairedArchive(
  archive: string,
  fixtureFile: string,
  consumer: "vercel" | "cloudflare",
) {
  const rows = await readManifest(archive);

  const demand = Schema.decodeUnknownSync(Schema.fromJsonString(PairedFixture.fields.run))(
    await Bun.file(fixtureFile + ".run.json").text(),
    { onExcessProperty: "error" },
  );

  const fixture = Schema.decodeUnknownSync(Schema.fromJsonString(PairedFixture))(
    await Bun.file(fixtureFile).text(),
    { onExcessProperty: "error" },
  );

  if (rows.length !== fixture.observations.length)
    throw new Error("Archive and paired trace lengths differ.");
  let reads = 0;

  return {
    run: demand,
    async read(ordinal: number, url: string, opts: RequestInit) {
      const row = rows[ordinal],
        slot = fixture.observations[ordinal];

      if (
        ordinal !== reads ||
        !row ||
        !slot ||
        row.sha256 !== slot.sha256 ||
        row.bytes !== slot.bytes ||
        row.url !== slot.url
      )
        throw new Error("Shared Bristol trace differs from the independently captured archive.");
      const file = Bun.file(join(archive, "bodies", row.name + ".html"));

      if (file.size !== row.bytes)
        throw new Error("Shared Bristol body is missing or has changed size.");
      const bytes = new Uint8Array(await file.arrayBuffer());

      const response = await Effect.runPromise(
        pairResponse(fixture, demand, ordinal, url, opts, slot.completedAt + 1, bytes, consumer),
      );

      reads++;

      return response;
    },
    complete() {
      if (reads !== rows.length)
        throw new Error("The crawler left shared Bristol observations unread.");

      return reads;
    },
  };
}
