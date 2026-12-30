import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedPaths, crawlerFiles, needsIngestionDeploy } from "./ingestion-changed.ts";

const bundled = await crawlerFiles();

describe("files the crawler deploy bundles", () => {
  test("include lazy connectors, shared code outside src/server/ingestion and edge packages", () => {
    for (const path of [
      "src/server/ingestion/urgiis-connector.ts",
      "src/lib/db.ts",
      "schema.ts",
      "edge/packages/inventory/src/source.ts",
      "edge/packages/crawlers/src/sources/row52.ts",
      "edge/packages/crawlers/src/sources/pyp.ts",
      "edge/apps/hosted/cloud/src/ingestion/container-engine-runner.ts",
      "edge/apps/hosted/cloud/src/ingestion/census-driver.ts",
      "edge/apps/hosted/cloud/src/infrastructure/database.ts",
    ])
      expect(bundled).toContain(path);
  });

  test("leave out the website, so its deploys do not interrupt a crawl", () => {
    const website = [
      "src/app/page.tsx",
      "edge/apps/marketing/src/pages/index.astro",
      "edge/apps/marketing/package.json",
      "edge/apps/hosted/cloud/src/marketing.ts",
      "src/server/ingestion/urgiis-connector.test.ts",
      "docs/rewrite-plan.md",
    ];

    expect(needsIngestionDeploy(website, bundled)).toBe(false);
  });

  test("deploy for build inputs nothing imports", () => {
    for (const path of ["bun.lock", "scripts/ingestion-container/Dockerfile", "edge/bun.lock"])
      expect(needsIngestionDeploy([path], bundled)).toBe(true);
  });
});

describe("changes since the last deploy", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ingestion-changed-"));

  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", ...args], { cwd });

    if (!run.success) throw new Error(run.stderr.toString());

    return run.stdout.toString().trim();
  };

  const commit = async (path: string) => {
    await Bun.write(join(cwd, path), path);
    git("add", "--all");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", path);

    return git("rev-parse", "HEAD");
  };

  beforeAll(() => {
    git("init", "-q");
  });
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  test("find a crawler fix below the last commit of a push", async () => {
    const deployed = await commit("README.md");
    await commit("src/lib/region.ts");
    const tip = await commit("docs/note.md");
    const changed = changedPaths(deployed, tip, cwd);

    expect(changed).toEqual(["docs/note.md", "src/lib/region.ts"]);
    expect(needsIngestionDeploy(changed, bundled)).toBe(true);
    expect(changedPaths(tip, tip, cwd)).toEqual([]);
    expect(needsIngestionDeploy([], bundled)).toBe(false);
  });

  test("deploy when the last deployed commit is unknown", () => {
    for (const base of ["", "f".repeat(40)]) {
      const changed = changedPaths(base, "HEAD", cwd);

      expect(changed).toBeNull();
      expect(needsIngestionDeploy(changed, bundled)).toBe(true);
    }
  });
});
