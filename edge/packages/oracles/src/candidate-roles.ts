import { lookup } from "node:dns/promises";
import { join } from "node:path";
import { Redacted } from "effect";
import { readPrivate, requirePrivateDirectory } from "./observation-files.ts";
import { CaptureFailed } from "./private-capture.ts";
import { observationPeriod } from "./search-observation-period.ts";

const fail = () =>
  new CaptureFailed({
    message: "Invalid private candidate role files or PlanetScale branch endpoint.",
  });

const host = "us-east-1.pg.psdb.cloud";
const login = observationPeriod.readerRole + ".3nd492ai74xz";
const approvedAddresses = new Set(["18.208.36.32", "34.204.145.167", "35.153.56.113"]);

const resolveDatabase = async () =>
  (await lookup(host, { all: true })).map((record) => record.address);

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

export async function candidateRoles(directory: string, resolve = resolveDatabase) {
  await requirePrivateDirectory(directory);
  const addresses = new Set(await resolve());

  if (
    addresses.size !== approvedAddresses.size ||
    [...addresses].some((ip) => !approvedAddresses.has(ip))
  )
    throw new CaptureFailed({
      message:
        "The PlanetScale gateway addresses changed. Recheck the branch, TLS identity and Boat egress rules before replay.",
    });
  const reader = await readPrivate(join(directory, "reader"), 2048);
  const relay = await readPrivate(join(directory, "relay"), 64);

  if (!reader || !relay || !/^[a-f0-9]{64}$/u.test(relay.toString("utf8"))) throw fail();

  return {
    reader: candidateReaderUrl(reader.toString("utf8")),
    relay: Redacted.make(relay.toString("utf8")),
  };
}
