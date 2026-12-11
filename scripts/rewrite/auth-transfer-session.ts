import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { betterAuth } from "better-auth/minimal";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { verifyPassword } from "better-auth/crypto";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { z } from "zod";
import * as schema from "../../schema";

const directory = z.string().min(1).parse(process.env.TEST_PG_SOCKET);
assert.ok((await stat(join(directory, ".s.PGSQL.5432"))).isSocket());
const mode = z.enum(["create", "present", "revoked"]).parse(process.argv[2]);
const pathname = join(directory, "legacy.sqlite");
const file = join(directory, "synthetic-session.json");
const Session = z.object({
  secret: z.string(),
  password: z.string(),
  cookie: z.string(),
  id: z.string(),
});
const previous =
  mode === "create"
    ? null
    : Session.parse(JSON.parse(await readFile(file, "utf8")));
const secret = previous?.secret ?? randomBytes(32).toString("hex");
using sqlite = new Database(
  pathname,
  mode === "create" ? { create: true } : { readonly: true },
);
if (mode === "create") {
  sqlite.exec(
    await readFile(
      new URL(
        "../../edge/packages/oracles/src/auth-transfer/fixtures/legacy.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
}
const auth = betterAuth({
  database: drizzleAdapter(drizzle(sqlite), { provider: "sqlite", schema }),
  baseURL: "https://junkyardindex.com",
  secret,
  advanced: { useSecureCookies: true },
  logger: { disabled: true },
  emailAndPassword: { enabled: true },
});
if (mode === "create") {
  const password = randomBytes(32).toString("hex");
  const response = await auth.api.signUpEmail({
    body: { email: "fixture@example.invalid", name: "Fixture", password },
    asResponse: true,
  });
  assert.equal(response.status, 200);
  const cookie = response.headers
    .getSetCookie()
    .find((x) => x.startsWith("__Secure-better-auth.session_token="))
    ?.split(";")[0];
  assert.ok(cookie);
  const { id } = z
    .object({ id: z.string() })
    .parse(sqlite.query("SELECT id FROM user").get());
  await writeFile(file, JSON.stringify({ secret, password, cookie, id }), {
    mode: 0o600,
    flag: "wx",
  });
  sqlite.run(
    "UPDATE user SET location_lat=?, location_lng=?, location_zip_code='00101', discord_app_installed=1, terms_accepted_at=?,terms_version='v1' WHERE id=?",
    [39.12345678901234, -111.005, 1780000000123, id],
  );
  sqlite.run(
    "INSERT INTO user(id,name,email,created_at,updated_at) VALUES ('retired','古い','retired@example.invalid',-123,1780000000987)",
  );
  sqlite.run(
    "INSERT INTO account(id,account_id,provider_id,user_id,access_token,refresh_token,id_token,access_token_expires_at,refresh_token_expires_at,updated_at) VALUES ('retired-link','stable-discord','discord','retired',?,?,?,?,?,?)",
    [
      randomBytes(32).toString("hex"),
      randomBytes(32).toString("hex"),
      randomBytes(32).toString("hex"),
      1780000000123,
      1780000000456,
      1780000000987,
    ],
  );
  sqlite.run(
    "INSERT INTO session(id,user_id,token,expires_at,updated_at) VALUES ('retired-session','retired',?,?,?)",
    [randomBytes(32).toString("hex"), 1780000000013, 1780000000007],
  );
  sqlite.run(
    "INSERT INTO verification(id,identifier,value,expires_at) VALUES ('pending','reset-fixture',?,?)",
    [randomBytes(32).toString("hex"), 1780000000017],
  );
} else {
  assert.ok(previous);
  const session = await auth.api.getSession({
    headers: new Headers({ cookie: previous.cookie }),
    query: { disableCookieCache: true, disableRefresh: true },
  });
  assert.equal(
    session?.user.id ?? null,
    mode === "present" ? previous.id : null,
  );
  const { password: hash } = z
    .object({ password: z.string() })
    .parse(
      sqlite
        .query(
          "SELECT password FROM account WHERE user_id=? AND provider_id='credential'",
        )
        .get(previous.id),
    );
  assert.ok(await verifyPassword({ hash, password: previous.password }));
}
console.log("Legacy SQLite credential and session fixture " + mode + ".");
