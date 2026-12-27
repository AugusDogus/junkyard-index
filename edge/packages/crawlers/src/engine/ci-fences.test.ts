import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const EDGE_ROOT = resolve(import.meta.dir, "../../../..");
const PLUGIN_SPECIFIER = resolve(EDGE_ROOT, "tools/oxlint/crawler-rules/index.ts");
const OXLINT_BIN = resolve(EDGE_ROOT, "node_modules/.bin/oxlint");

function runCrawlerOxlint(relFilePath: string, source: string) {
  const root = mkdtempSync(join(tmpdir(), "crawler-oxlint-"));
  tempDirs.push(root);

  const configPath = join(root, ".oxlintrc.json");

  writeFileSync(
    configPath,
    JSON.stringify({
      plugins: ["typescript"],
      jsPlugins: [{ name: "crawler-rules", specifier: PLUGIN_SPECIFIER }],
      rules: {
        "crawler-rules/no-crawler-plumbing": "error",
        "crawler-rules/require-documented-limit-override": "error",
      },
    }),
  );

  const targetFile = join(root, relFilePath);
  mkdirSync(dirname(targetFile), { recursive: true });
  writeFileSync(targetFile, source);

  const proc = Bun.spawnSync([OXLINT_BIN, "-c", configPath, targetFile], {
    cwd: root,
  });

  return {
    exitCode: proc.exitCode,
    output: proc.stdout.toString() + proc.stderr.toString(),
  };
}

describe("CI fence rules: crawler-rules oxlint plugin", () => {
  test("accepts a clean declarative crawler source with documented limit override", () => {
    const cleanSource = [
      'import { documentedOverride } from "../engine/public.ts";',
      "",
      "export const demoSource = {",
      '  source: "bigd",',
      "  site: {",
      '    baseUrl: "https://bigd.test",',
      '    platform: "custom",',
      '    transport: "http",',
      "    limits: {",
      '      requestTimeoutMs: documentedOverride(45_000, "Origin takes up to 40s under load."),',
      '      maxBodyBytes: { value: 50_000_000, reason: "Single 50 MiB HTML roster response." },',
      "    },",
      "  },",
      "};",
    ].join("\n");

    const res = runCrawlerOxlint("packages/crawlers/src/sources/bigd.ts", cleanSource);
    expect(res.exitCode).toBe(0);
  });

  test("rejects raw fetch, timeouts, byte caps, retries, User-Agent, Retry-After, 429, hashing, gzip, cursor tokens, and undocumented overrides", () => {
    const violatingSource = [
      "const REQUEST_TIMEOUT_MS = 15_000;",
      "const MAX_BODY_BYTES = 2_000_000;",
      "const MAX_RETRIES = 3;",
      'const headers = { "User-Agent": "CustomBot/1.0", "Retry-After": "10" };',
      "export async function badFetch(url: string) {",
      "  const ctrl = new AbortController();",
      "  setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);",
      "  const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });",
      "  if (res.status === 429) return null;",
      '  const digest = createHash("sha256");',
      "  const packed = gzipSync(Buffer.from(url));",
      '  const token = "gzip-base64-v1";',
      "  return { headers, digest, packed, token, MAX_BODY_BYTES, MAX_RETRIES };",
      "}",
      "export const badConfig = {",
      "  limits: {",
      "    requestTimeoutMs: 12_000,",
      '    maxBodyBytes: { value: 10_000_000, reason: "short" },',
      "  },",
      "};",
    ].join("\n");

    const res = runCrawlerOxlint("packages/crawlers/src/sources/bad-source.ts", violatingSource);
    expect(res.exitCode).not.toBe(0);
    expect(res.output).toContain("crawler-rules(no-crawler-plumbing)");
    expect(res.output).toContain("crawler-rules(require-documented-limit-override)");
    expect(res.output).toContain("fetch");
    expect(res.output).toContain("AbortSignal");
    expect(res.output).toContain("User-Agent");
    expect(res.output).toContain("Retry-After");
    expect(res.output).toContain("HTTP 429");
    expect(res.output).toContain("createHash");
    expect(res.output).toContain("gzipSync");
    expect(res.output).toContain("gzip-base64-v1");
    expect(res.output).toContain("REQUEST_TIMEOUT_MS");
    expect(res.output).toContain("MAX_BODY_BYTES");
    expect(res.output).toContain("requestTimeoutMs");
    expect(res.output).toContain("maxBodyBytes");
  });

  test("enforces the same plumbing restrictions inside packages/crawlers/src/platforms/", () => {
    const violatingPlatform = [
      "export async function loadPage(url: string) {",
      "  return fetch(url);",
      "}",
    ].join("\n");

    const res = runCrawlerOxlint(
      "packages/crawlers/src/platforms/bad-platform.ts",
      violatingPlatform,
    );

    expect(res.exitCode).not.toBe(0);
    expect(res.output).toContain("crawler-rules(no-crawler-plumbing)");
  });
});
