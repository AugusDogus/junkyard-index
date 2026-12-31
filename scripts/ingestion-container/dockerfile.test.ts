import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const EDGE_DIR = path.join(REPO_ROOT, "edge");
const DOCKERFILE_PATH = path.join(import.meta.dirname, "Dockerfile");
const DOCKERIGNORE_PATH = path.join(
  import.meta.dirname,
  "Dockerfile.dockerignore",
);

interface IgnoreRule {
  readonly negated: boolean;
  readonly regex: RegExp;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanDockerPath(raw: string): string {
  return path.posix
    .normalize(raw.replace(/\\/g, "/"))
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

function compileDockerPattern(pattern: string): RegExp {
  const cleaned = cleanDockerPath(pattern);
  let regexSource = "^";

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === "*") {
      if (cleaned[i + 1] === "*") {
        if (cleaned[i + 2] === "/") {
          regexSource += "(?:.*/)?";
          i += 2;
        } else {
          regexSource += ".*";
          i += 1;
        }
      } else {
        regexSource += "[^/]*";
      }
    } else if (ch === "?") {
      regexSource += "[^/]";
    } else if (ch !== undefined) {
      regexSource += escapeRegExp(ch);
    }
  }

  regexSource += "$";
  return new RegExp(regexSource);
}

function parseDockerignore(content: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }

    const negated = trimmed.startsWith("!");
    const pattern = (negated ? trimmed.slice(1) : trimmed).trim();
    if (pattern === "" || pattern === ".") {
      continue;
    }

    rules.push({
      negated,
      regex: compileDockerPattern(pattern),
    });
  }

  return rules;
}

function pathAncestorsAndSelf(relPath: string): string[] {
  const cleaned = cleanDockerPath(relPath);
  const parts = cleaned
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  const prefixes: string[] = [];

  for (let i = 1; i <= parts.length; i += 1) {
    prefixes.push(parts.slice(0, i).join("/"));
  }

  return prefixes;
}

function matchesOrParentMatches(
  rules: readonly IgnoreRule[],
  relPath: string,
): boolean {
  const candidates = pathAncestorsAndSelf(relPath);
  let excluded = false;

  for (const rule of rules) {
    if (candidates.some((candidate) => rule.regex.test(candidate))) {
      excluded = !rule.negated;
    }
  }

  return excluded;
}

function isIncludedInDockerContext(
  rules: readonly IgnoreRule[],
  relPath: string,
): boolean {
  return pathAncestorsAndSelf(relPath).every(
    (prefix) => !matchesOrParentMatches(rules, prefix),
  );
}

function readEdgeWorkspacePackageJsons(): string[] {
  const rawManifest: unknown = JSON.parse(
    fs.readFileSync(path.join(EDGE_DIR, "package.json"), "utf8"),
  );
  if (
    typeof rawManifest !== "object" ||
    rawManifest === null ||
    !("workspaces" in rawManifest) ||
    !Array.isArray(rawManifest.workspaces)
  ) {
    throw new Error("edge/package.json must declare a workspaces array");
  }

  const workspaces: string[] = [];
  for (const entry of rawManifest.workspaces) {
    if (typeof entry !== "string") {
      throw new Error("edge/package.json workspaces entries must be strings");
    }
    workspaces.push(entry);
  }

  const matched = new Set<string>();
  for (const pattern of workspaces) {
    const normalizedPattern = cleanDockerPath(pattern);
    const glob = new Bun.Glob(`${normalizedPattern}/package.json`);
    for (const relMatch of glob.scanSync({ cwd: EDGE_DIR, onlyFiles: true })) {
      matched.add(cleanDockerPath(`edge/${relMatch}`));
    }
  }

  return [...matched].sort();
}

interface PreInstallCopyEntry {
  readonly source: string;
  readonly destPath: string;
}

function parsePreInstallCopies(
  dockerfileContent: string,
): PreInstallCopyEntry[] {
  const lines = dockerfileContent.split(/\r?\n/);
  const installLineIndex = lines.findIndex((line) =>
    /^RUN\s+.*cd\s+edge\s+&&\s+bun\s+install\s+--frozen-lockfile\b/.test(
      line.trim(),
    ),
  );

  if (installLineIndex === -1) {
    throw new Error(
      "Dockerfile is missing the edge bun install --frozen-lockfile RUN instruction",
    );
  }

  let copiedEntries: PreInstallCopyEntry[] = [];
  for (const rawLine of lines.slice(0, installLineIndex)) {
    const trimmed = rawLine.trim();
    if (/^FROM\s+/i.test(trimmed)) {
      copiedEntries = [];
      continue;
    }
    if (!/^COPY\s+/i.test(trimmed)) {
      continue;
    }

    const tokens = trimmed
      .slice(4)
      .trim()
      .split(/\s+/)
      .filter((token) => !token.startsWith("--"));

    if (tokens.length < 2) {
      continue;
    }

    const rawDest = tokens[tokens.length - 1];
    if (rawDest === undefined) {
      continue;
    }
    const sources = tokens.slice(0, -1);
    const destIsDir = rawDest.endsWith("/") || sources.length > 1;
    const cleanedDest = cleanDockerPath(rawDest);

    for (const rawSource of sources) {
      const source = cleanDockerPath(rawSource);
      const destPath = destIsDir
        ? cleanDockerPath(
            path.posix.join(cleanedDest, path.posix.basename(source)),
          )
        : cleanedDest;
      copiedEntries.push({ source, destPath });
    }
  }

  return copiedEntries;
}

function isCopiedAtSamePath(
  entries: readonly PreInstallCopyEntry[],
  targetPath: string,
): boolean {
  return entries.some(
    (entry) =>
      (entry.source === targetPath && entry.destPath === targetPath) ||
      (entry.source === entry.destPath &&
        targetPath.startsWith(`${entry.source}/`)),
  );
}

describe("ingestion container Dockerfile and .dockerignore", () => {
  test("copies and allowlists every edge workspace package.json before bun install --frozen-lockfile", () => {
    const workspacePackageJsons = readEdgeWorkspacePackageJsons();
    expect(workspacePackageJsons.length).toBeGreaterThan(0);
    expect(workspacePackageJsons).toContain("edge/packages/email/package.json");

    const dockerfile = fs.readFileSync(DOCKERFILE_PATH, "utf8");
    const preInstallCopies = parsePreInstallCopies(dockerfile);

    const requiredPreInstallFiles = [
      "edge/package.json",
      "edge/bun.lock",
      ...workspacePackageJsons,
    ];
    const missingCopies = requiredPreInstallFiles.filter(
      (filePath) => !isCopiedAtSamePath(preInstallCopies, filePath),
    );
    expect(missingCopies).toEqual([]);

    const dockerignore = fs.readFileSync(DOCKERIGNORE_PATH, "utf8");
    const ignoreRules = parseDockerignore(dockerignore);

    const excludedManifests = requiredPreInstallFiles.filter(
      (filePath) => !isIncludedInDockerContext(ignoreRules, filePath),
    );
    expect(excludedManifests).toEqual([]);
  });

  test(".dockerignore keeps only package.json for manifest-only edge packages", () => {
    const dockerignore = fs.readFileSync(DOCKERIGNORE_PATH, "utf8");
    const ignoreRules = parseDockerignore(dockerignore);

    expect(
      isIncludedInDockerContext(
        ignoreRules,
        "edge/packages/email/package.json",
      ),
    ).toBe(true);
    expect(
      isIncludedInDockerContext(
        ignoreRules,
        "edge/packages/email/src/index.ts",
      ),
    ).toBe(false);
    expect(
      isIncludedInDockerContext(
        ignoreRules,
        "edge/packages/oracles/package.json",
      ),
    ).toBe(true);
    expect(
      isIncludedInDockerContext(
        ignoreRules,
        "edge/packages/oracles/src/index.ts",
      ),
    ).toBe(false);
    expect(
      isIncludedInDockerContext(
        ignoreRules,
        "edge/packages/inventory/src/index.ts",
      ),
    ).toBe(true);
  });
});
