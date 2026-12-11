import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Effect, Redacted } from "effect";
import { openArchive, saveArchive } from "./archive.ts";
import { captureSqlite, receipts } from "./snapshot.ts";

test("fenced capture keeps credentials encrypted, empty-table receipts and immutable archive contents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jyi-auth-capture-"));
  const key = Redacted.make(randomBytes(32).toString("hex"));

  try {
    const path = join(dir, "legacy.sqlite");
    const output = join(dir, "encrypted");
    const secret = randomBytes(32).toString("hex");
    {
      using db = new Database(path, { create: true });
      db.exec(await readFile(new URL("./fixtures/legacy.sql", import.meta.url), "utf8"));
      db.run(
        "INSERT INTO user(id,name,email,created_at,updated_at,location_lat) VALUES ('a','Fixture','fixture@example.invalid',1234567890123,1234567890124,0.1234567890123456)",
      );
      db.run(
        "INSERT INTO session(id,user_id,token,expires_at,updated_at) VALUES ('s','a',?,1234567890125,1234567890124)",
        [secret],
      );
    }

    const snapshot = await Effect.runPromise(captureSqlite(path));
    await Effect.runPromise(saveArchive(output, snapshot, key));
    const bytes = await readFile(output);
    expect(bytes.toString()).not.toContain(secret);
    expect((await stat(output)).mode & 0o777).toBe(0o600);
    expect(await Effect.runPromise(openArchive(output, key))).toEqual(snapshot);
    expect(receipts(snapshot).map((r) => r.count)).toEqual([1, 0, 1, 0]);
    expect(
      await Effect.runPromise(
        Effect.isFailure(openArchive(output, Redacted.make(randomBytes(32).toString("hex")))),
      ),
    ).toBe(true);
    expect(await Effect.runPromise(Effect.isFailure(saveArchive(output, snapshot, key)))).toBe(
      true,
    );
    expect(await readFile(output)).toEqual(bytes);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
