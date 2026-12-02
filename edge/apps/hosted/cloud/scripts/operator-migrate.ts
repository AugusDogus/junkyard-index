import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const defaultBinding = join(homedir(), ".cache/junkyard-index/rewrite-deploy/database.env");

class OperatorFailure extends Error {}

async function loadBinding(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
    throw new OperatorFailure(
      "Could not open the private database binding. Supply its file path and check ownership.",
    );
  });

  try {
    const info = await file.stat();

    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
      throw new OperatorFailure(
        "The database binding must be a regular file owned by you with owner-only permissions.",
      );

    const binding = parseEnv(await file.readFile("utf8")).PG_MIGRATION_URL;

    if (binding) {
      const url = URL.parse(binding);

      if (
        url &&
        (url.protocol === "postgresql:" || url.protocol === "postgres:") &&
        url.username &&
        url.password &&
        url.hostname.endsWith(".pg.psdb.cloud") &&
        url.pathname === "/postgres"
      )
        return binding;
    }

    throw new OperatorFailure("The private binding needs a PlanetScale Postgres migration URL.");
  } finally {
    await file.close();
  }
}

async function run() {
  const [operation, bindingFile = defaultBinding, ...extra] = process.argv.slice(2);

  if ((operation !== "check" && operation !== "apply") || extra.length)
    throw new OperatorFailure("Use migrate:operator check|apply [binding-file].");

  const binding = await loadBinding(bindingFile);

  if (operation === "check") {
    console.log("Protected PlanetScale migration binding is ready.");

    return;
  }

  const script = fileURLToPath(new URL("../src/migrate.ts", import.meta.url));

  const child = Bun.spawn([process.execPath, "--no-env-file", script], {
    env: { PG_MIGRATION_URL: binding },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });

  const status = await child.exited;

  if (status !== 0)
    throw new OperatorFailure(
      `Postgres migration exited with status ${status}. Verify the branch and migration journal with the read-only connection before retrying.`,
    );

  console.log("Postgres migration completed.");
}

try {
  await run();
} catch (error) {
  console.error(
    error instanceof OperatorFailure ? error.message : "The protected migration command failed.",
  );
  process.exitCode = 1;
}
