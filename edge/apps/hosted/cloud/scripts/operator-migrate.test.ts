import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixtureBinding = "postgresql://fixture:fixture-password@fixture.pg.psdb.cloud/postgres";

test("only uses the protected migration binding and keeps subprocess output private", async () => {
  const directory = await mkdtemp(join(tmpdir(), "jyi-migration-operator-"));
  const scripts = join(directory, "scripts");
  const source = join(directory, "src");
  const env = join(directory, "database.env");
  const operator = join(scripts, "operator-migrate.ts");
  const migration = join(source, "migrate.ts");

  try {
    await Promise.all([mkdir(scripts), mkdir(source)]);
    await Bun.write(operator, Bun.file(new URL("./operator-migrate.ts", import.meta.url)));
    await writeFile(
      env,
      `PG_MIGRATION_URL="${fixtureBinding}"\nPG_ORIGIN_PASSWORD=runtime-fixture\n`,
      { mode: 0o600 },
    );
    await writeFile(
      migration,
      `const correct = process.env.PG_MIGRATION_URL === ${JSON.stringify(fixtureBinding)};
      if (!correct || process.env.PG_ORIGIN_PASSWORD) process.exit(4);
      console.log(process.env.PG_MIGRATION_URL);
      console.error("fixture-password");`,
    );

    const invoke = (operation: string, file = env) =>
      Bun.spawnSync([process.execPath, "--no-env-file", operator, operation, file], {
        env: { PG_MIGRATION_URL: "inherited-fixture", PG_ORIGIN_PASSWORD: "other-fixture" },
      });

    const check = invoke("check");

    expect(check.exitCode).toBe(0);
    expect(check.stdout.toString()).toBe("Protected PlanetScale migration binding is ready.\n");

    const applied = invoke("apply");

    expect(applied.exitCode).toBe(0);
    expect(applied.stdout.toString()).toBe("Postgres migration completed.\n");
    expect(applied.stderr.toString()).toBe("");

    await writeFile(migration, 'console.error("fixture-password");process.exit(3);');

    const failed = invoke("apply");

    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.toString()).toContain("exited with status 3");
    expect(failed.stderr.toString()).not.toContain("fixture-password");

    const symlinkPath = join(directory, "linked.env");

    await symlink(env, symlinkPath);
    expect(invoke("check", symlinkPath).exitCode).toBe(1);

    await chmod(env, 0o644);
    expect(invoke("check").exitCode).toBe(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
