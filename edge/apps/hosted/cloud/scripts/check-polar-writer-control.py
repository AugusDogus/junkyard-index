"""Exercise the offline SQLite controller and runtime authority on a disposable Postgres cluster."""

import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import uuid


def check(command, env, *, accepted=True):
    result = subprocess.run(command, env=env, text=True, capture_output=True, timeout=60)
    if accepted != (result.returncode == 0):
        raise RuntimeError(f"{Path(command[1]).name} returned {result.returncode}, expected success={accepted}")
    if accepted and result.stdout.startswith("{"):
        return json.loads(result.stdout)
    return None


def rehearse(directory):
    socket = Path(os.environ["TEST_PG_SOCKET"])
    assert socket.parent == Path("/tmp") and socket.name.startswith("jyi-postgres.")
    assert (socket / ".s.PGSQL.5432").is_socket()
    source = Path(directory) / "legacy.sqlite"
    scope = {
        "BILLING_POLAR_ENVIRONMENT": "sandbox",
        "BILLING_POLAR_ORGANIZATION_ID": "fixture-org",
        "POLAR_INGRESS_GENERATION": "a" * 64,
        "POLAR_CONTROL_READ_END": "2026-11-30T01:00:00.123456Z",
    }
    with sqlite3.connect(source) as db:
        db.executescript(Path(os.environ["POLAR_LEGACY_MIGRATION"]).read_text())
        db.execute(
            "INSERT INTO polar_admission_generation(singleton,environment,organization_id,generation,read_end,mode,grant_id) VALUES(1,?,?,?,?,'fenced',NULL)",
            [scope[key] for key in ("BILLING_POLAR_ENVIRONMENT", "BILLING_POLAR_ORGANIZATION_ID", "POLAR_INGRESS_GENERATION", "POLAR_CONTROL_READ_END")],
        )
    import getpass
    url = f"postgresql://{getpass.getuser()}@localhost/postgres?host={socket}"
    env = dict(os.environ, **scope, PG_MIGRATION_URL=url, PG_ADMISSION_READ_URL=f"postgresql://polar_reader@localhost/postgres?host={socket}",
               BILLING_RUNTIME_CLOUD=str(Path.cwd()), POLAR_CONTROL_SQLITE=str(source),
               POLAR_CONTROL_PREVIOUS_GRANT="none", POLAR_CONTROL_GRANT=str(uuid.uuid4()), POLAR_WRITER_REVISION="0")
    check(["bun", "src/migrate.ts"], env)
    psql = [str(Path(os.environ["TEST_PG_BIN"]) / "psql"), url, "-v", "ON_ERROR_STOP=1", "-c"]
    check([*psql, "CREATE ROLE polar_reader LOGIN; GRANT USAGE ON SCHEMA billing TO polar_reader; GRANT SELECT ON billing.polar_writer,billing.polar_legacy_grant,billing.polar_rollback_release TO polar_reader"], env)
    legacy = ["bun", str(Path(env["POLAR_CONTROL_ORACLES"]) / "src/polar-admission-control.ts"), "sqlite"]
    writer = ["bun", "scripts/polar-writer.ts"]
    verifier = ["bun", "scripts/verify-polar-legacy-grant.ts"]
    initial = check([*legacy, "read"], env)
    env["POLAR_CONTROL_LEDGER_SHA256"] = initial["ledgerSha256"]
    check(verifier, env, accepted=False)
    check([*writer, "legacy", "sqlite"], dict(env, PG_ADMISSION_READ_URL=url), accepted=False)
    # The reserved grant survived the failed external verification. Its grant has never been consumed.
    assert check([*legacy, "read"], env)["grantId"] is None
    check([*writer, "candidate", "sqlite"], dict(env, POLAR_WRITER_REVISION="1"), accepted=False)
    assert check(verifier, env) == {"verified": True, "source": "bootstrap"}
    assert check([*writer, "legacy", "sqlite"], env) == {"mode": "legacy", "revision": "1"}
    assert check([*writer, "legacy", "sqlite"], env) == {"mode": "legacy", "revision": "1"}
    active = check([*legacy, "read"], env)
    assert active["mode"] == "active" and active["grantId"] == env["POLAR_CONTROL_GRANT"]
    check([*legacy, "fence"], dict(env, POLAR_CONTROL_PREVIOUS_GRANT=str(uuid.uuid4())), accepted=False)
    fence = check([*legacy, "fence"], dict(env, POLAR_CONTROL_PREVIOUS_GRANT=active["grantId"]))
    assert fence["mode"] == "fenced" and fence["grantId"] == active["grantId"]
    check([*writer, "legacy", "sqlite"], env, accepted=False)
    # Use psql variables for the sealed SQLite readback in the disposable import fixture.
    sql = """INSERT INTO billing.polar_generation VALUES(true,'sandbox','fixture-org',repeat('c',64),now(),now());
      INSERT INTO billing.polar_admission_base VALUES(true,repeat('a',64),'sandbox','fixture-org',repeat('c',64),repeat('f',64),'auth','ops',:'digest');
      INSERT INTO billing.polar_legacy_record VALUES('polar_admission_generation','1',jsonb_build_object('generation',repeat('a',64),'environment','sandbox',
        'organization_id','fixture-org','read_end',:'horizon','mode','fenced','grant_id',:'grant'));"""
    subprocess.run([*psql[:-1], "-v", "digest=" + fence["ledgerSha256"], "-v", "horizon=" + fence["readEnd"],
                    "-v", "grant=" + fence["grantId"]], input=sql, text=True, check=True, capture_output=True)
    opened = check([*writer, "candidate", "sqlite"], dict(env, POLAR_WRITER_REVISION="1"))
    assert opened == {"mode": "candidate", "revision": "2"}
    check(verifier, env, accepted=False)
    check([*legacy, "activate"], env, accepted=False)
    print(json.dumps({"activeLegacyGrants": 1, "activationRetries": 1, "fencedLegacyGrants": 1,
                      "candidateOwners": 1, "staleGrantReopens": 0}))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as scratch:
        rehearse(scratch)
