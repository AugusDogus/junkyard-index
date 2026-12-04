import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function polarAdmissionDatabase() {
  const migrations = new URL("../../../drizzle/", import.meta.url);
  const polarMigrations = (await readdir(migrations))
    .filter((name) => /^\d+_polar_(admission|signup_roster)\.sql$/u.test(name))
    .sort();
  if (polarMigrations.length !== 2)
    throw Error(
      "The Polar fixture needs both the admission and signup roster migrations.",
    );

  const dir = await mkdtemp(join(tmpdir(), "polar-admission-"));
  const url = "file:" + join(dir, "source.sqlite");
  const client = createClient({ url });
  await client.executeMultiple(`
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE user(id text primary key);
    CREATE TABLE billing_operation(user_id text primary key references user(id) on delete cascade,state text not null,token text,expires_at integer not null);
    CREATE TABLE saved_search(id text primary key,user_id text not null,email_alerts_enabled integer,discord_alerts_enabled integer,email_config_version integer,discord_config_version integer,updated_at integer);
    CREATE TABLE search_notification_intent(id text primary key,user_id text not null,status text,attempts integer,delivered_at integer,cancelled_at integer,claim_token text,last_error text);
    INSERT INTO user VALUES ('u1'),('u2');
    INSERT INTO saved_search VALUES ('s','u1',1,1,2,5,0);
    INSERT INTO search_notification_intent VALUES ('n','u1','pending',0,NULL,NULL,NULL,NULL);
    `);
  for (const migration of polarMigrations) {
    await client.executeMultiple(
      await readFile(new URL(migration, migrations), "utf8"),
    );
  }
  await client.executeMultiple(`
    INSERT INTO polar_admission_generation VALUES (1,'handoff-A','sandbox','org','2026-01-01T00:00:00.000000Z','active','grant-A');
    INSERT INTO polar_admission_customer VALUES ('u1','customer1','full',NULL,NULL),('u2','customer2','free',NULL,NULL);
    INSERT INTO polar_admission_product VALUES ('lite-month','lite'),('full-month','full');`);
  return {
    client,
    db: drizzle(client),
    url,
    async [Symbol.asyncDispose]() {
      client.close();
      await rm(dir, { force: true, recursive: true });
    },
  };
}
