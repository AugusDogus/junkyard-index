import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ConfigProvider, Effect, Schema } from "effect";
import {
  ordinaryVinplusReader,
  vinplusOrdinaryIdentity,
  vinplusRuntimeSchedule,
} from "./ordinary.ts";
import { VinplusPublication } from "./publication.ts";

const first = "31000000-0000-4000-8000-000000000001";
const second = "31000000-0000-4000-8000-000000000002";
const utc = Date.parse("2026-12-03T09:00:00Z");
const terminal = '{"source":"vinplus","phase":"complete","yards":[["Synthetic é"]]}';

const request = Schema.fromJsonString(
  Schema.Struct({
    requests: Schema.Tuple([
      Schema.Struct({
        type: Schema.Literal("execute"),
        stmt: Schema.Struct({
          sql: Schema.String,
          args: Schema.Array(
            Schema.Struct({ type: Schema.Literals(["integer", "text"]), value: Schema.String }),
          ),
        }),
      }),
      Schema.Struct({ type: Schema.Literal("close") }),
    ]),
  }),
);

function fixture() {
  const sqlite = new Database(":memory:");
  const reads: string[] = [];
  sqlite.exec(`CREATE TABLE ingestion_run(id text PRIMARY KEY,commit_started_at int,inventory_published_at int,publication_sequence int,inventory_outcome text,accepted_sources text);
    CREATE TABLE ingestion_source_run(run_id text,source text,status text,acceptance_status text,started_at int,
    pages_processed int,unique_vehicles int,vehicles_processed int,rejected_vehicles int,duplicate_vehicles int,next_cursor text);`);

  const accept = (
    id: string,
    parentOutcome: string,
    cursor: string | null,
    sources = '["vinplus"]',
  ) => {
    sqlite
      .query("INSERT INTO ingestion_run VALUES(?,?,?,?,?,?)")
      .run(id, utc + 1000, utc + 2000, 1, parentOutcome, sources);
    sqlite
      .query(
        "INSERT INTO ingestion_source_run VALUES(?,'vinplus','success','accepted',?,1151,7635,7749,114,0,?)",
      )
      .run(id, utc, cursor);
  };

  const transport: (url: URL, init: RequestInit) => Promise<Response> = async (url, init) => {
    expect(String(url)).toBe("https://fixture.turso.io/v2/pipeline");
    expect(init?.redirect).toBe("manual");

    const {
      requests: [{ stmt }],
    } = Schema.decodeUnknownSync(request)(init?.body);

    const { sql, args } = stmt;
    expect(sql.startsWith("SELECT ")).toBe(true);
    reads.push(sql);

    const rows = sqlite
      .query(sql)
      .values(...args.map(({ type, value }) => (type === "integer" ? Number(value) : value)));

    return Response.json({
      results: [
        {
          type: "ok",
          response: {
            type: "execute",
            result: {
              affected_row_count: 0,
              rows: rows.map((row) => row.map((value) => ({ type: "text", value }))),
            },
          },
        },
        { type: "ok", response: { type: "close" } },
      ],
    });
  };

  return {
    sqlite,
    reads,
    accept,
    read: () =>
      Effect.runPromise(
        ordinaryVinplusReader("libsql://fixture.turso.io", "test-token", transport),
      ),
  };
}

test("selects the next accepted parent, then pins its exact raw terminal cursor and stable candidate ID", async () => {
  const { sqlite, reads, accept, read } = fixture();

  try {
    accept(first, "published", terminal, '["pyp"]');
    accept(second, "published_degraded", terminal);
    const reader = await read();
    const selected = await Effect.runPromise(reader.next(utc - 1, utc - 1));

    if (!selected) throw Error("Missing SQL fixture candidate.");
    expect(selected.legacyRunId).toBe(second);
    expect(reads).toHaveLength(1);
    expect(reads[0]).not.toContain("next_cursor");
    const { release, raw } = await Effect.runPromise(reader.archive(selected));
    expect(Schema.is(VinplusPublication)(release)).toBe(true);
    expect(raw).toBe(terminal);
    expect(release.archiveDigest).toBe(createHash("sha256").update(terminal).digest("hex"));
    expect(release.runId).toBe(vinplusOrdinaryIdentity(selected).runId);
    expect(release.runId).not.toBe(second);
    expect(release.ordinaryClock).toEqual({ commitStartedAt: utc + 1000, publishedAt: utc + 2000 });
    expect(await Effect.runPromise(reader.next(utc + 1, utc + 2000))).toBeNull();
    sqlite.exec("UPDATE ingestion_run SET inventory_published_at=inventory_published_at+1");
    await expect(Effect.runPromise(reader.archive(selected))).rejects.toThrow("acceptance changed");
    sqlite.exec("UPDATE ingestion_source_run SET next_cursor=NULL");
    await expect(Effect.runPromise(reader.archive(selected))).rejects.toThrow("archive expired");
  } finally {
    sqlite.close();
  }
});

test("holds ambiguous or unpublished ordinary days without requesting any cursor", async () => {
  const { sqlite, reads, accept, read } = fixture();

  try {
    accept(first, "staged", terminal);
    const reader = await read();
    expect(await Effect.runPromise(reader.next(utc, 0))).toBeNull();
    sqlite.exec("UPDATE ingestion_run SET inventory_outcome='published'");
    accept(second, "published", terminal);
    await expect(Effect.runPromise(reader.next(utc, 0))).rejects.toThrow("share a UTC source day");
    expect(reads).toHaveLength(2);
    expect(reads.every((sql) => !sql.includes("next_cursor"))).toBe(true);
  } finally {
    sqlite.close();
  }
});

test("reads the deployed schedule mode from the Worker text binding", async () => {
  const mode = (settings: Record<string, string>) =>
    Effect.runPromise(
      vinplusRuntimeSchedule.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(settings))),
      ),
    );

  expect(await mode({ VINPLUS_ORDINARY_MODE: "ordinary" })).toBe(true);
  expect(await mode({ VINPLUS_ORDINARY_MODE: "disabled" })).toBe(false);
  expect(await mode({ VINPLUS_ORDINARY_SCHEDULE: "true" })).toBe(false);
  await expect(mode({ VINPLUS_ORDINARY_MODE: "true" })).rejects.toThrow();
});
