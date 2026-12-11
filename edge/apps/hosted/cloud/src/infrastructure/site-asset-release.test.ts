import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { siteAssetRelease } from "./site-asset-release.ts";

test("requires complete native client builds and rejects symlinks and unexpected entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "site-release-"));

  const scan = () =>
    Effect.runPromiseExit(siteAssetRelease(root).pipe(Effect.provide(NodeServices.layer)));

  const astro = join(root, "_astro");

  try {
    await mkdir(join(root, "assets"));
    await writeFile(join(root, "assets/search-Ab12Cd34.js"), "dashboard");
    expect((await scan())._tag).toBe("Failure");
    await mkdir(astro);
    expect((await scan())._tag).toBe("Failure");
    const sheet = join(astro, "public.Ab12Cd34.css");
    await writeFile(sheet, "astro");
    expect((await scan())._tag).toBe("Success");
    const extra = join(astro, "other.Ab12Cd34.css");
    await symlink(sheet, extra);
    expect((await scan())._tag).toBe("Failure");
    await rm(extra);
    await mkdir(extra);
    expect((await scan())._tag).toBe("Failure");
    await rm(extra, { recursive: true });
    await writeFile(sheet + ".map", "map");
    expect((await scan())._tag).toBe("Failure");
    await rm(astro, { recursive: true });
    await symlink(join(root, "assets"), astro);
    expect((await scan())._tag).toBe("Failure");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
