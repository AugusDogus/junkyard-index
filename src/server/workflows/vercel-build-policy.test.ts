import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { getVercelBuildSteps } from "../../../scripts/vercel-build";

const VercelConfig = z.object({ buildCommand: z.string() });

describe("Vercel build policy", () => {
  test("git deployments run the migrating build script", () => {
    const config = VercelConfig.parse(
      JSON.parse(
        readFileSync(new URL("../../../vercel.json", import.meta.url), "utf8"),
      ),
    );
    expect(config.buildCommand).toBe("bun run vercel:build");
  });

  test.each(["production", "preview"])(
    "migrates and stores the inventory snapshot before a %s build",
    (environment) => {
      expect(getVercelBuildSteps(environment)).toEqual([
        ["bun", "run", "db:migrate"],
        ["bun", "run", "inventory:project"],
        ["bun", "run", "build"],
      ]);
    },
  );

  test.each(["development", undefined])(
    "does not migrate outside Vercel deployments (%s)",
    (environment) => {
      expect(getVercelBuildSteps(environment)).toEqual([
        ["bun", "run", "build"],
      ]);
    },
  );
});
