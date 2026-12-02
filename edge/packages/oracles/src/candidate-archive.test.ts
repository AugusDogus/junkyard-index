import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Redacted } from "effect";
import { candidateArchive, candidateCaps } from "./candidate-archive.ts";
import { candidateRoles, candidateReaderUrl } from "./candidate-roles.ts";
import { observationPeriod } from "./search-observation-period.ts";

const token = Redacted.make("e".repeat(64));

const endpoint =
  "postgresql://" +
  observationPeriod.readerRole +
  ".3nd492ai74xz:fixture@us-east-1.pg.psdb.cloud:6432/postgres?sslmode=verify-full";

const json = (b: string) => new Response(b, { headers: { "content-type": "application/json" } });
const currentAddresses = () => Promise.resolve(["34.204.145.167", "35.153.56.113", "18.208.36.32"]);

test("pins the branch, principal, verified TLS and owned private role files", async () => {
  expect(Redacted.value(candidateReaderUrl(endpoint))).toBe(endpoint);

  for (const [from, to] of [
    ["6432", "5432"],
    ["3nd492ai74xz", "other"],
    [observationPeriod.label, observationPeriod.label === "dec03" ? "dec01" : "dec03"],
    ["us-east-1", "us-west-2"],
    ["/postgres", "/other"],
    ["verify-full", "require"],
    ["verify-full", "verify-full&host=elsewhere"],
    ["verify-full", "verify-full&user=postgres"],
    ["?sslmode", "?dbname=postgres&sslmode"],
  ] as const)
    expect(() => candidateReaderUrl(endpoint.replace(from, to))).toThrow("Invalid private");
  const dir = await mkdtemp(join(tmpdir(), "candidate-roles-"));

  try {
    await chmod(dir, 0o700);
    await writeFile(join(dir, "reader"), endpoint, { mode: 0o600 });
    await writeFile(join(dir, "relay"), Redacted.value(token), { mode: 0o600 });
    expect(Redacted.value((await candidateRoles(dir, currentAddresses)).relay)).toBe(
      Redacted.value(token),
    );
    await expect(
      candidateRoles(dir, async () => ["192.0.2.1", "35.153.56.113", "18.208.36.32"]),
    ).rejects.toThrow("gateway addresses changed");
    await expect(
      candidateRoles(dir, async () => ["35.153.56.113", "18.208.36.32"]),
    ).rejects.toThrow("gateway addresses changed");
    await chmod(join(dir, "reader"), 0o644);
    await expect(candidateRoles(dir, currentAddresses)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reads only fixed authenticated archive keys and preserves exact bounded bytes", async () => {
  const src = candidateArchive(token, async (url, options) => {
    expect(url.href).toBe(
      "https://junkyardindex.com/api/internal/rewrite/candidate/v1/" +
        observationPeriod.start +
        "/buyer/00.json",
    );
    expect(options.redirect).toBe("error");
    expect(new Headers(options.headers).get("authorization")).toBe(
      "Bearer " + Redacted.value(token),
    );

    return json("\uFEFF{}");
  });

  expect(await src.get("buyer", 0)).toBe("\uFEFF{}");
  await expect(src.get("buyer", 48)).rejects.toThrow();
  await expect(
    candidateArchive(token, async () => json("a".repeat(candidateCaps.slots + 1))).get("slots", 0),
  ).rejects.toThrow("byte limit");
  await expect(
    candidateArchive(token, async () => new Response("{}", { status: 302 })).get("buyer", 0),
  ).rejects.toThrow();
});

test("accepts a lost or duplicate supplement acknowledgement only after byte-identical readback", async () => {
  for (const status of [201, 412, 503, 0]) {
    const archive = candidateArchive(token, async (_url, options) => {
      if (options.method === "GET") return json("{}");
      expect(options.method).toBe("PUT");
      expect(new Headers(options.headers).get("if-none-match")).toBe("*");

      if (status === 0) throw Error("lost response");

      return new Response(null, { status });
    });

    await archive.publish(0, "{}");
    await expect(archive.publish(0, "[]")).rejects.toThrow("readback");
  }

  const denied = candidateArchive(token, async () => new Response(null, { status: 412 }));
  await expect(denied.admit(0, "a".repeat(64))).rejects.toThrow("not newly acknowledged");
});
