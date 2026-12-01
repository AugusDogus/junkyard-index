import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strickerProfile, verifyStricker } from "../canary/census.ts";
import { hollanderProfileRoster } from "./hollander-profile-fixture.ts";

const [size = String(strickerProfile.rows), privateDir] = process.argv.slice(2);
const rows = Number(size);

assert.ok(rows === strickerProfile.rows || rows === 24_920, "Pass 12456 or 24920 rows.");

if (privateDir) {
  const receipt = await verifyStricker(rows, (phase) =>
    Bun.file(join(privateDir, phase + ".html")),
  );

  console.log(JSON.stringify(receipt));
} else {
  const dir = await mkdtemp(join(tmpdir(), "hollander-container-profile-"));

  try {
    for (const phase of ["opening", "closing"] as const) {
      const written: number = await Bun.write(
        join(dir, phase + ".html"),
        hollanderProfileRoster(strickerProfile.yard, rows, strickerProfile.bytes, phase),
      );

      assert.equal(written, strickerProfile.bytes);
    }

    // Fixture preparation runs outside the timed process.
    const measured = Bun.spawn(
      ["/usr/bin/time", "-v", process.execPath, import.meta.path, size, dir],
      {
        stdout: "inherit",
        stderr: "inherit",
      },
    );

    assert.equal(await measured.exited, 0, "Stricker container profile failed.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
