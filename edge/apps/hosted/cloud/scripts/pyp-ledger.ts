import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { openPypDay, readPypDay, sealPypDay } from "../src/crawl-budget/pyp-operator.ts";
import { PypBooking, pypAliases } from "../src/crawl-budget/pyp-protocol.ts";

const [mode, input, output] = process.argv.slice(2);
const dayFormat = /^\d{4}-\d{2}-\d{2}$/u;

if (
  !input ||
  (mode === "open" && output) ||
  (mode === "seal" && (!dayFormat.test(input) || output)) ||
  (mode === "read" && (!dayFormat.test(input) || !output)) ||
  (mode !== "open" && mode !== "seal" && mode !== "read")
) {
  throw new Error(
    "Use pyp-ledger open <booking.json>, seal <day>, or read <day> <private-directory>.",
  );
}

const credentials = mode === "read" ? "PYP_LEDGER_READ_URL" : "PYP_LEDGER_WRITE_URL";

const url = await Effect.runPromise(
  Effect.gen(function* () {
    return yield* Config.Redacted(credentials);
  }),
);

const database = PgClient.layer({ url, maxConnections: 1, prepare: false });

if (mode === "open") {
  const booking = Schema.decodeUnknownSync(Schema.fromJsonString(PypBooking), {
    onExcessProperty: "error",
  })(await Bun.file(input).text());

  const opened = await Effect.runPromise(openPypDay(booking).pipe(Effect.provide(database)));

  if (!opened)
    throw new Error(
      "PYP reservation refused. Check UTC boundaries, existing reservations and outstanding alias attempts.",
    );
  console.log(JSON.stringify({ day: booking.day, opened }));
} else if (mode === "seal") {
  const sealed = await Effect.runPromise(sealPypDay(input).pipe(Effect.provide(database)));

  if (!sealed)
    throw new Error(
      "PYP day could not seal. Check the late window, outstanding attempts and indefinite alias cooldown.",
    );
  console.log(JSON.stringify({ day: input, sealed }));
} else if (output) {
  const raw = await Effect.runPromise(readPypDay(input).pipe(Effect.provide(database)));

  if (!raw) throw new Error("The PYP day has no sealed reservation with a bound sender.");

  const bytes = JSON.stringify(raw.ledger) + "\n";
  const { ledger: _ledger, deploymentId, capturedAt, ...counts } = raw;
  const start = Date.parse(input + "T00:00:00Z");

  const manifest = {
    day: input,
    from: new Date(start).toISOString(),
    until: new Date(start + 86_400_000).toISOString(),
    capturedAt: new Date(capturedAt).toISOString(),
    aliases: pypAliases,
    stacks: ["vercel", "cloudflare"],
    rawSha256: createHash("sha256").update(bytes).digest("hex"),
    ...counts,
  };

  const options = { mode: 0o600, flag: "wx" };
  await writeFile(join(output, "authority.original.json"), JSON.stringify(raw) + "\n", options);
  await writeFile(join(output, "ledger.json"), bytes, options);
  await writeFile(
    join(output, "ledger.json.manifest.json"),
    JSON.stringify(manifest) + "\n",
    options,
  );
  console.log(JSON.stringify({ day: input, deploymentId, ...counts }));
}
