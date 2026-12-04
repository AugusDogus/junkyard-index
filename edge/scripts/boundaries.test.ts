import { expect, test } from "bun:test";
import { copyFile, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("boundaries rejects a TypeScript import from a package into an app", async () => {
  const edge = resolve(import.meta.dir, "..");
  const fixture = await mkdtemp(join(tmpdir(), "edge-boundaries-"));

  try {
    for (const file of ["package.json", ".dependency-cruiser.cjs"]) {
      await copyFile(join(edge, file), join(fixture, file));
    }

    await symlink(join(edge, "node_modules"), join(fixture, "node_modules"), "dir");
    await Bun.write(join(fixture, "apps/example/value.ts"), "export const value = 1;");
    await Bun.write(
      join(fixture, "packages/example/illegal.ts"),
      'import { value } from "../../apps/example/value.ts";\nexport const observed: number = value;',
    );

    const result = await Bun.$`bun run boundaries`.cwd(fixture).quiet().nothrow();
    expect(result.text()).toContain("packages-do-not-import-apps");
    expect(result.text()).toContain("packages/example/illegal.ts");
    expect(result.text()).toContain("apps/example/value.ts");
    expect(result.exitCode).toBe(1);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
