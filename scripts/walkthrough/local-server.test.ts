import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCAFFOLD } from "./local-server";

const repoRoot = join(import.meta.dir, "..", "..");

describe("SCAFFOLD", () => {
  // The local build refuses to start when an anchor is missing or repeated.
  test.each(SCAFFOLD.map((edit) => [edit.file, edit.from] as const))(
    "%s has exactly one %p",
    (file, from) => {
      const source = readFileSync(join(repoRoot, file), "utf8");
      expect(source.split(from).length - 1).toBe(1);
    },
  );
});
