import { join } from "node:path";
import { Redacted } from "effect";
import { readPrivate, requirePrivateDirectory } from "./observation-files.ts";
import { CaptureFailed } from "./private-capture.ts";

const fail = () =>
  new CaptureFailed({
    message: "Invalid private candidate role files or PlanetScale branch endpoint.",
  });

const host = "us-east-1.pg.psdb.cloud";
const login = "jyi_buyer_witness_dec01.3nd492ai74xz";

export function candidateReaderUrl(value: string) {
  try {
    const u = new URL(value);

    if (
      value !== value.trim() ||
      u.protocol !== "postgresql:" ||
      u.hostname !== host ||
      u.port !== "6432" ||
      u.pathname !== "/postgres" ||
      u.username !== login ||
      !u.password ||
      u.hash ||
      u.searchParams.get("sslmode") !== "verify-full" ||
      u.searchParams.size !== 1
    )
      throw fail();

    return Redacted.make(u.toString());
  } catch {
    throw fail();
  }
}

export async function candidateRoles(directory: string) {
  await requirePrivateDirectory(directory);
  const reader = await readPrivate(join(directory, "reader"), 2048);
  const relay = await readPrivate(join(directory, "relay"), 64);

  if (!reader || !relay || !/^[a-f0-9]{64}$/u.test(relay.toString("utf8"))) throw fail();

  return {
    reader: candidateReaderUrl(reader.toString("utf8")),
    relay: Redacted.make(relay.toString("utf8")),
  };
}
