import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "edge-boundaries-"));
  roots.push(root);
  const edge = join(root, "edge");
  mkdirSync(edge);

  const config = join(edge, ".dependency-cruiser.cjs");
  copyFileSync(join(import.meta.dir, "../../.dependency-cruiser.cjs"), config);

  function write(path: string, source: string) {
    const file = join(edge, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }

  function check() {
    const result = Bun.spawnSync(["node", join(import.meta.dir, "check.ts")], { cwd: edge });

    return { status: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
  }

  return { edge, config, write, check };
}

test("enforces all four boundaries on source files and workspace exports", () => {
  const { edge, write, check } = fixture();
  write(
    "apps/hosted/cloud/package.json",
    JSON.stringify({
      name: "worker-api",
      exports: { ".": { types: "./api.d.ts", default: "./dist/api.js" } },
    }),
  );
  write("apps/hosted/cloud/api.d.ts", "export type Api = string;");
  write("apps/hosted/cloud/dist/api.js", "export const api = 1;");
  write("apps/hosted/cloud/src/crawl-report.ts", "export {};");
  write("../legacy.ts", "export {};");
  mkdirSync(join(edge, "node_modules"));
  symlinkSync("../apps/hosted/cloud", join(edge, "node_modules/worker-api"), "dir");
  write(
    "packages/oracles/src/probe.ts",
    [
      'import "../../../apps/hosted/cloud/src/crawl-report.ts";',
      'import "./missing.ts";',
      'import "../../../../legacy.ts";',
      'export { api } from "worker-api";',
    ].join("\n"),
  );
  write("apps/marketing/page.tsx", 'export type { Api } from "worker-api";');

  const { status, output } = check();
  expect(status).toBe(1);
  expect(output).toContain(
    "packages-do-not-import-apps: packages/oracles/src/probe.ts → apps/hosted/cloud/src/crawl-report.ts",
  );
  expect(output).toContain("resolve-local-imports: packages/oracles/src/probe.ts → ./missing.ts");
  expect(output).toContain("stay-in-edge-workspace: packages/oracles/src/probe.ts → ../legacy.ts");
  expect(output).toContain(
    "packages-do-not-import-apps: packages/oracles/src/probe.ts → apps/hosted/cloud/dist/api.js",
  );
  expect(output).toContain(
    "client-does-not-import-workers: apps/marketing/page.tsx → apps/hosted/cloud/api.d.ts",
  );
});

test("requires type references to resolve through the types export", () => {
  const { edge, write, check } = fixture();
  write("node_modules/client-env/package.json", '{"exports":{"types":"./client.d.ts"}}');
  write("node_modules/client-env/client.d.ts", "export {};");
  write("apps/marketing/page.tsx", '/// <reference types="client-env" />\nexport {};');

  expect(check().status).toBe(0);

  rmSync(join(edge, "node_modules/client-env/client.d.ts"));
  const { status, output } = check();
  expect(status).toBe(1);
  expect(output).toContain("resolve-local-imports: apps/marketing/page.tsx → client-env");
});

test("fails when a new TSX source is missing from an otherwise populated graph", () => {
  const { config, write, check } = fixture();
  write("packages/shared/index.ts", "export {};");
  write("apps/marketing/omitted.tsx", "export const page = <main />;");
  appendFileSync(config, '\nmodule.exports.options.exclude = { path: "omitted[.]tsx$" };\n');

  const { status, output } = check();
  expect(status).toBe(1);
  expect(output).toContain("Incomplete boundary check");
  expect(output).toContain("apps/marketing/omitted.tsx");
});

test("allows crawler sources to import engine/public and platforms", () => {
  const { write, check } = fixture();
  write("packages/crawlers/src/engine/public.ts", "export const ok = true;");
  write(
    "packages/crawlers/src/platforms/good-platform.ts",
    'export { ok } from "../engine/public.ts";',
  );
  write(
    "packages/crawlers/src/sources/good-source.ts",
    [
      'import { ok } from "../engine/public.ts";',
      'import { ok as platformOk } from "../platforms/good-platform.ts";',
      "export const ready = ok && platformOk;",
    ].join("\n"),
  );

  expect(check().status).toBe(0);
});

test("enforces crawler-sources-public-api-only and crawler-platforms-public-api-only", () => {
  const { write, check } = fixture();
  write("packages/crawlers/src/engine/transport.ts", "export const secret = true;");
  write(
    "packages/crawlers/src/sources/bad-source.ts",
    'export { secret } from "../engine/transport.ts";',
  );
  write(
    "packages/crawlers/src/platforms/bad-platform.ts",
    [
      'import { createHash } from "node:crypto";',
      'import { secret } from "../engine/transport.ts";',
      "export const bad = [createHash, secret];",
    ].join("\n"),
  );

  const { status, output } = check();
  expect(status).toBe(1);
  expect(output).toContain(
    "crawler-sources-public-api-only: packages/crawlers/src/sources/bad-source.ts → packages/crawlers/src/engine/transport.ts",
  );
  expect(output).toContain(
    "crawler-platforms-public-api-only: packages/crawlers/src/platforms/bad-platform.ts → packages/crawlers/src/engine/transport.ts",
  );
  expect(output).toContain(
    "crawler-platforms-public-api-only: packages/crawlers/src/platforms/bad-platform.ts → crypto",
  );
});
