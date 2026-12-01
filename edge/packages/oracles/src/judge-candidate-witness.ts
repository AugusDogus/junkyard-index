import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { judgeCandidateWindow } from "./candidate-witness-judge.ts";
import { CaptureFailed } from "./private-capture.ts";

const absent = Schema.is(Schema.Struct({ code: Schema.Literal("ENOENT") }));

const ledger = Schema.fromJsonString(
  Schema.Array(Schema.NullOr(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)))).check(
    Schema.makeFilter((entries) => entries.length === 16),
  ),
);

const [directory, ...versions] = process.argv.slice(2);

if (
  !directory ||
  !versions.length ||
  versions.some((version) => !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(version))
)
  throw new CaptureFailed({
    message:
      "Pass the private evidence directory and the verified Worker version IDs for this window.",
  });

const dir = await lstat(directory);

if (!dir.isDirectory() || dir.mode & 0o077)
  throw new CaptureFailed({ message: "Candidate evidence directory must have mode 0700." });

async function read(path: string, limit: number) {
  try {
    const info = await lstat(path);

    if (!info.isFile() || info.mode & 0o077 || info.size > limit) throw Error();

    return await Bun.file(path).text();
  } catch (error) {
    if (absent(error)) return undefined;
    throw new CaptureFailed({
      message: "A candidate evidence file failed its size, permissions or read check.",
    });
  }
}

const hours = [];

for (let n = 0; n < 48; n++) {
  const key = String(n).padStart(2, "0");
  const buyer = await read(join(directory, "buyer-" + key + ".json"), 3 * 1024 * 1024);

  if (buyer === undefined)
    throw new CaptureFailed({ message: "Missing sealed buyer source for hour " + key + "." });
  const supplement = await read(join(directory, "candidate-" + key + ".json"), 8 * 1024 * 1024);
  const receipts = await read(join(directory, "slots-" + key + ".json"), 2048);

  const slotDigests =
    receipts === undefined ? undefined : Schema.decodeUnknownSync(ledger)(receipts);

  hours.push({ buyer, supplement, slotDigests });
}

console.log(JSON.stringify(await Effect.runPromise(judgeCandidateWindow(hours, versions))));
