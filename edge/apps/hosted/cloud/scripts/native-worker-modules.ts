import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";

const ModuleName = Schema.String.check(Schema.isPattern(/^[\w-][\w.-]*\.js(?:\.map)?$/u));
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const WorkerManifest = Schema.Struct({
  compatibility: Schema.Struct({ date: Schema.String, flags: Schema.Array(Schema.String) }),
  nativeBundleHash: Digest,
  main: ModuleName,
  modules: Schema.NonEmptyArray(
    Schema.Struct({
      path: ModuleName,
      bytes: Schema.Int.check(Schema.isGreaterThan(0)),
      sha256: Digest,
    }),
  ),
});

export const readModuleName = Schema.decodeUnknownSync(ModuleName);

async function readManifest(path: string) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(WorkerManifest))(
    await readFile(path, "utf8"),
  );
}

export async function verifyNativeWorker(expectedManifest: string, directory: string) {
  const expected = await readManifest(expectedManifest);
  const actual = await readManifest(join(directory, "manifest.json"));
  const paths = expected.modules.map(({ path }) => path).toSorted();

  if (!paths.includes(expected.main) || new Set(paths).size !== paths.length)
    throw new Error("The expected manifest must name one entry point and unique module paths.");

  const entries = await readdir(directory, { withFileTypes: true });

  if (
    entries.some((entry) => !entry.isFile()) ||
    JSON.stringify(entries.map((entry) => entry.name).toSorted()) !==
      JSON.stringify([...paths, "manifest.json"].toSorted())
  )
    throw new Error(
      "The module directory must contain exactly the files listed in the expected manifest.",
    );

  if (
    expected.main !== actual.main ||
    expected.nativeBundleHash !== actual.nativeBundleHash ||
    JSON.stringify(expected.compatibility) !== JSON.stringify(actual.compatibility) ||
    JSON.stringify(expected.modules.toSorted((a, b) => a.path.localeCompare(b.path))) !==
      JSON.stringify(actual.modules.toSorted((a, b) => a.path.localeCompare(b.path)))
  )
    throw new Error("The built module manifest differs from the expected release manifest.");

  for (const { path, bytes, sha256 } of expected.modules) {
    const data = await readFile(join(directory, path));

    if (data.length !== bytes || createHash("sha256").update(data).digest("hex") !== sha256)
      throw new Error("Module bytes differ from the expected release manifest for " + path + ".");
  }
}
