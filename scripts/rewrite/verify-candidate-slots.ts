import { strict as assert } from "node:assert";
import { z } from "zod/v4";
import {
  admitScript,
  reserveScript,
  slotLedger,
} from "../../src/server/rewrite-candidate/ledger";

async function docker(...args: string[]) {
  const command = Bun.spawn(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, output] = await Promise.all([
    command.exited,
    new Response(command.stdout).text(),
  ]);
  if (status !== 0)
    throw Error("Disposable Redis verification failed during " + args[0]);
  return output.trim();
}

const id = await docker(
  "run",
  "--rm",
  "-d",
  "--network",
  "none",
  "redis:7-alpine",
);
try {
  let active = true;
  const ledger = slotLedger(async (script, keys, args) => {
    const values = [...args];
    if (script === reserveScript) {
      const now = Date.now();
      values[3] = active ? now - 10000 : now + 60000;
      values[4] = now + 120000;
      values[5] = Math.ceil(now / 1000) + 240;
    }
    if (script === admitScript) {
      const now = Date.now();
      values[1] = active ? now - 10000 : now + 60000;
      values[2] = now + 120000;
      values[3] = Math.ceil(now / 1000) + 240;
    }
    const raw = await docker(
      "exec",
      id,
      "redis-cli",
      "--json",
      "EVAL",
      script,
      String(keys.length),
      ...keys,
      ...values.map(String),
    );
    return z.json().parse(JSON.parse(raw));
  });
  const claim = "a".repeat(64),
    predicate = "b".repeat(64),
    next = "c".repeat(64),
    third = "d".repeat(64),
    digest = "e".repeat(64);
  const concurrent = await Promise.all(
    Array.from({ length: 24 }, () => ledger.reserve(0, 0, claim, predicate)),
  );
  const scanAdmissions = await Promise.all(
    Array.from({ length: 24 }, () => ledger.admit(0, claim)),
  );
  assert.equal(scanAdmissions.filter(Boolean).length, 1);
  assert.equal(await ledger.admitted(0, claim), true);
  assert.equal(await ledger.admitted(0, next), false);
  assert.equal(await ledger.admit(0, next), false);
  assert.equal(concurrent.filter((r) => r === "fresh").length, 1);
  assert.equal(concurrent.filter((r) => r === "pending").length, 23);
  assert.equal(await ledger.reserve(0, 0, third, predicate), "refused");
  assert.equal(await ledger.finish(0, 0, third, digest), false);
  assert.equal(await ledger.finish(0, 0, claim, digest), true);
  assert.equal(await ledger.reserve(0, 0, claim, predicate), digest);
  assert.equal(await ledger.finish(0, 0, claim, next), false);
  assert.equal(await ledger.reserve(0, 1, claim, next), "fresh");
  assert.equal(await ledger.reserve(0, 2, claim, third), "refused");
  const rest = await Promise.all(
    Array.from({ length: 14 }, (_, i) =>
      ledger.reserve(0, i + 2, claim, i % 2 ? predicate : next),
    ),
  );
  assert.ok(rest.every((r) => r === "fresh"));
  const again = await Promise.all(
    Array.from({ length: 16 }, (_, i) =>
      ledger.reserve(0, i, claim, predicate),
    ),
  );
  assert.ok(again.every((r) => r !== "fresh"));
  assert.deepEqual(await ledger.digests(0), [digest, ...Array(15).fill(null)]);
  active = false;
  assert.equal(await ledger.admit(1, claim), false);
  assert.equal(await ledger.reserve(1, 0, claim, predicate), "refused");
  console.log(
    JSON.stringify({
      racingClaims: 24,
      firstScanAdmissions: 1,
      firstWins: 1,
      maxPhysicalSlots: 16,
      maxPredicates: 2,
      clockRefusals: 1,
    }),
  );
} finally {
  await docker("rm", "-f", id);
  assert.equal(await docker("ps", "-aq", "--filter", "id=" + id), "");
}
