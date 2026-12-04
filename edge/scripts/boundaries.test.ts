import { expect, test } from "bun:test";
import { copyFile, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const usingImport = `export async function read() {
  using resource = (await import("../../apps/example/resource.ts")).open();
  return resource;
}`;

test.each([
  {
    name: "allows an app import inside a using declaration",
    importer: "apps/consumer/read.ts",
    source: usingImport,
    exitCode: 0,
  },
  {
    name: "rejects a package-to-app import inside a using declaration",
    importer: "packages/consumer/read.ts",
    source: usingImport,
    exitCode: 1,
  },
  {
    name: "rejects a static package-to-app import",
    importer: "packages/consumer/read.ts",
    source:
      'import { open } from "../../apps/example/resource.ts";\nexport const resource = open();',
    exitCode: 1,
  },
  {
    name: "rejects a type-only package-to-app import",
    importer: "packages/consumer/read.ts",
    source:
      'import type { open } from "../../apps/example/resource.ts";\nexport type Open = typeof open;',
    exitCode: 1,
  },
])("boundaries $name", async ({ importer, source, exitCode }) => {
  const edge = resolve(import.meta.dir, "..");
  const fixture = await mkdtemp(join(tmpdir(), "edge-boundaries-"));
  const target = "apps/example/resource.ts";

  try {
    for (const file of ["package.json", ".dependency-cruiser.cjs"]) {
      await copyFile(join(edge, file), join(fixture, file));
    }

    await symlink(join(edge, "node_modules"), join(fixture, "node_modules"), "dir");
    await Bun.write(
      join(fixture, target),
      "export function open() { return { [Symbol.dispose]() {} }; }",
    );
    await Bun.write(join(fixture, importer), source);

    const result = await Bun.$`bun run boundaries`.cwd(fixture).quiet().nothrow();
    expect(result.exitCode).toBe(exitCode);

    if (exitCode === 1) {
      expect(result.text()).toContain("packages-do-not-import-apps");
      expect(result.text()).toContain(importer);
      expect(result.text()).toContain(target);
    }
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
