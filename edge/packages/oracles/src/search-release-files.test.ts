import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest } from "./candidate-slot.ts";
import { WINDOW_START } from "./hourly-shadow-inputs.ts";
import { readSearchRelease } from "./search-release-files.ts";
import { releaseHourFixture, workerVersion } from "./search-release-fixture.ts";

const base = () => ({
  version: 1,
  windowStart: WINDOW_START,
  approvedVersions: [workerVersion],
  hours: Array.from({ length: 48 }, () => null),
  days: [{}, {}],
});

async function save(dir: string, file: string, body: string) {
  await writeFile(join(dir, file), body, { mode: 0o600 });

  return { file, sha256: digest(body) };
}

test("loads only manifest-pinned bytes including the independently retained relay roster", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jyi-release-files-"));

  try {
    const { input } = releaseHourFixture(0);

    if (!input.supplement || !input.slotDigests) throw Error("Missing fixture slot.");
    const buyer = await save(dir, "buyer-00.json", input.buyer);
    const supplement = await save(dir, "candidate-00.json", input.supplement);
    const roster = await save(dir, "slots-00.json", JSON.stringify(input.slotDigests));
    const raw = await save(dir, "raw.json", '{"test":true}\n');
    const fixture = base();

    const manifest = {
      ...fixture,
      hours: [
        { buyer: buyer.sha256, supplement: supplement.sha256, slots: roster.sha256 },
        ...fixture.hours.slice(1),
      ],
      scopes: [raw],
      days: [
        {
          corpus: { corpus: raw, replay: raw, rosters: [{ roster: raw, receipt: raw }] },
          corpusRun: raw,
          goldens: { legacy: raw, candidate: raw },
        },
        {},
      ],
    };

    const pin = await save(dir, "search-release-custody.json", JSON.stringify(manifest));
    const loaded = await readSearchRelease(dir, pin.sha256);
    expect(loaded.hours).toHaveLength(48);
    expect(loaded.hours[0]).toEqual(input);
    expect(loaded.hours[1]).toBeNull();
    expect(loaded.days[0].corpus?.rosters?.[0]?.receipt.bytes).toBe('{"test":true}\n');
    expect(loaded.days[0].goldens?.legacy.sha256).toBe(raw.sha256);
    expect(loaded.days[0].corpusRun?.bytes).toBe(loaded.scopes[0]?.bytes);
    await expect(readSearchRelease(dir, "f".repeat(64))).rejects.toThrow("SHA-256 mismatch");
    await writeFile(join(dir, roster.file), JSON.stringify(Array.from({ length: 16 }, () => null)));
    await expect(readSearchRelease(dir, pin.sha256)).rejects.toThrow("slots-00.json");
    await rm(join(dir, roster.file));
    await expect(readSearchRelease(dir, pin.sha256)).rejects.toThrow("Missing pinned");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects traversal, symlink, shared files, wrong window and self-attested pass flags", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jyi-release-invalid-"));

  try {
    const source = await save(dir, "proof.json", "{}");
    const fixture = base();

    for (const changed of [
      { ...fixture, windowStart: WINDOW_START + 1 },
      { ...fixture, hours: fixture.hours.slice(1) },
      { ...fixture, scopes: [{ ...source, file: "../proof.json" }] },
      { ...fixture, days: [{ passed: true }, {}] },
      { ...fixture, approvedVersions: ["unknown"] },
    ]) {
      const pin = await save(dir, "search-release-custody.json", JSON.stringify(changed));
      await expect(readSearchRelease(dir, pin.sha256)).rejects.toThrow();
    }

    const linked = join(dir, "link.json");
    await symlink(join(dir, source.file), linked);

    const pin = await save(
      dir,
      "search-release-custody.json",
      JSON.stringify({ ...fixture, scopes: [{ ...source, file: "link.json" }] }),
    );

    await expect(readSearchRelease(dir, pin.sha256)).rejects.toThrow();
    await rm(linked);
    await writeFile(linked, "{}", { mode: 0o600 });
    await chmod(linked, 0o644);
    await expect(readSearchRelease(dir, pin.sha256)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
