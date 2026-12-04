import { createClient } from "@libsql/client/web";
import { readdir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { z } from "zod/v4";
import { arioOrdinaryCodes } from "../../src/server/ingestion/autorecycler-ordinary-retention";
import {
  ARIO_CUSTOMER_YARDS,
  arioLocationCode,
} from "../../src/server/ingestion/autorecycler-ario-yards";
import { ordinaryProviderDigest as hash } from "../../src/server/ingestion/ordinary-provider-archive";

const { positionals, values } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: { "publication-clock": { type: "boolean", default: false } },
});
const [legacyRunId, local, out] = z
  .tuple([z.uuidv4(), z.string().min(1), z.string().min(1)])
  .parse(positionals);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const clock = z.int().positive();
const ledger = z.object({
  sourceRunId: z.literal(legacyRunId + ":autorecycler"),
  startedAt: clock,
  completedAt: clock,
  commitStartedAt: clock.nullable(),
  publishedAt: clock,
  terminal: z.literal("complete"),
});
const checkpoint = z.object({
  version: z.literal(1),
  step: z.object({ runId: z.literal(legacyRunId) }),
  before: z.object({ sha256: digest }),
  after: z.object({ sha256: digest, phase: z.enum(["ario-read", "ario"]) }),
});
const yard = z.object({
  version: z.literal(1),
  step: z.object({ runId: z.literal(legacyRunId) }),
  code: z.string(),
  checkpointSha256: digest,
  accepted: z.int().positive(),
  vinSha256: digest,
});

async function objects(directory: string) {
  const names = (await readdir(directory)).filter((name) =>
    name.endsWith(".json.gz"),
  );
  if (!names.length || names.length > 120)
    throw Error("Expected a bounded set of private Ario proof objects.");

  const results = [];
  let total = 0;
  for (const name of names) {
    const key = digest.parse(name.slice(0, -".json.gz".length));
    const path = resolve(directory, name);
    if ((await stat(path)).size > 16 * 1024 * 1024)
      throw Error("Private Ario proof exceeds its compressed size limit.");
    const raw = gunzipSync(await readFile(path), {
      maxOutputLength: 16 * 1024 * 1024,
    });
    total += raw.length;
    if (total > 32 * 1024 * 1024 || hash(raw) !== key)
      throw Error(
        "Private Ario proof exceeds its archive limit or differs from its name.",
      );
    results.push({ key, raw, value: JSON.parse(raw.toString("utf8")) });
  }
  return results;
}

const client = createClient({
  url: z.string().min(1).parse(process.env.TURSO_DATABASE_URL),
  authToken: z.string().min(1).parse(process.env.TURSO_AUTH_TOKEN),
});

try {
  const { rows } = await client.execute({
    sql: `select s.id as sourceRunId, r.started_at as startedAt, s.completed_at as completedAt,
      r.commit_started_at as commitStartedAt, r.inventory_published_at as publishedAt, json_extract(s.next_cursor, '$.phase') as terminal
      from ingestion_source_run s join ingestion_run r on r.id=s.run_id
      where r.id=? and s.source='autorecycler' and s.status='success'
        and s.acceptance_status='accepted' and r.inventory_outcome in ('published','published_degraded')`,
    args: [legacyRunId],
  });
  const [run] = z.tuple([ledger]).parse(rows);
  if (run.startedAt > run.completedAt || run.completedAt > run.publishedAt)
    throw Error(
      "Accepted AutoRecycler ledger publication clock is inconsistent.",
    );

  const claim = run.commitStartedAt;
  if (
    values["publication-clock"] &&
    (claim === null || claim < run.completedAt || claim > run.publishedAt)
  )
    throw Error(
      "The accepted AutoRecycler run lacks a valid commit claim between source completion and publication. Check the original ledger before sealing this run.",
    );

  const segments = (await objects(local)).map((entry) => ({
    ...entry,
    step: checkpoint.parse(entry.value),
  }));
  const links = new Map(
    segments.map((entry) => [entry.step.before.sha256, entry]),
  );
  const successors = new Set(segments.map((entry) => entry.step.after.sha256));
  const first = segments.filter(
    (entry) => !successors.has(entry.step.before.sha256),
  );
  const [start] = first;
  if (
    !start ||
    first.length !== 1 ||
    links.size !== segments.length ||
    successors.size !== segments.length
  )
    throw Error(
      "The ordinary AutoRecycler checkpoint chain is forked or incomplete.",
    );

  const order = [];
  let next = start.step.before.sha256;
  while (links.size > 0) {
    const entry = links.get(next);
    if (!entry)
      throw Error("The ordinary AutoRecycler checkpoint chain has a gap.");
    links.delete(next);
    order.push(entry);
    next = entry.step.after.sha256;
  }
  if (order.at(-1)?.step.after.phase !== "ario")
    throw Error(
      "The ordinary AutoRecycler checkpoint chain has no winning closing rank.",
    );

  const yardProof = await Promise.all(
    ARIO_CUSTOMER_YARDS.filter((config) =>
      arioOrdinaryCodes.includes(arioLocationCode(config)),
    ).map(async (config) => {
      const [entry] = z
        .tuple([z.object({ value: yard })])
        .parse(await objects(resolve(local, "yard", config.slug)));
      const { code, accepted, vinSha256 } = entry.value;
      if (code !== arioLocationCode(config))
        throw Error("The AutoRecycler proof names another physical yard.");
      return { code, accepted, vinSha256 };
    }),
  );

  const day = new Date(run.startedAt - 7 * 3600000).toISOString().slice(0, 10);
  const prefix = `archive/autorecycler/${day}/${legacyRunId}/`;
  const manifest = Buffer.from(
    JSON.stringify({
      day,
      legacyRunId,
      sourceRunId: run.sourceRunId,
      startedAt: run.startedAt,
      ...(values["publication-clock"] ? { commitStartedAt: claim } : {}),
      publishedAt: run.publishedAt,
      checkpoints: order.map(({ key }) => key),
      yards: yardProof,
    }),
  );
  const manifestSha = hash(manifest);
  for (const entry of order)
    await Bun.write(
      resolve(out, prefix + "checkpoint/" + entry.key),
      entry.raw,
      { createPath: true },
    );
  await Bun.write(resolve(out, prefix + "manifest/" + manifestSha), manifest, {
    createPath: true,
  });
  console.log(
    JSON.stringify({
      day,
      legacyRunId,
      manifest: manifestSha,
      checkpoints: order.length,
      yards: yardProof.length,
    }),
  );
} finally {
  client.close();
}
