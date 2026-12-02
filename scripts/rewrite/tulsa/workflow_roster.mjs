// Trusted operator only. Select run metadata without resolving Workflow inputs or outputs.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [modules, directory, operation, since, until] = process.argv.slice(2);
const sdk = (name) => pathToFileURL(join(modules, name)).href;
const { getAuthToken } = await import(sdk("@workflow/cli/dist/lib/inspect/auth.js"));
const { createWorld } = await import(sdk("@workflow/world-vercel/dist/index.js"));
const project = JSON.parse(await readFile(".vercel/project.json", "utf8"));
assert.equal(project.projectId, "prj_GDydBUwufnOWA5Jh8s4cGrUjcLhE");
assert.equal(project.orgId, "team_chGtHrLCr1eN8bDITt196H6s");
const token = await getAuthToken();
assert.ok(token);
const world = createWorld({ token, projectConfig: { teamId: project.orgId, projectId: project.projectId,
  projectName: "junkyard-index", environment: "production" } });
const persist = (name, obj) => writeFile(join(directory, name), JSON.stringify(obj), { flag: "wx", mode: 0o600 });

async function pages(label, list, verifyPage, select, pageLimit) {
  const seen = new Set();
  let cursor;
  for (let i = 0; i < pageLimit; i++) {
    const page = await list({ cursor, limit: 100, sortOrder: "asc" });
    verifyPage(page);
    const data = page.data.map(select);
    assert.ok(data.length <= 100);
    await persist(label + "-" + i + ".json", { cursor: cursor ?? null, data, hasMore: page.hasMore, next: page.cursor ?? null });
    if (!page.hasMore) return;
    assert.ok(data.length && page.cursor && !seen.has(page.cursor));
    cursor = page.cursor;
    seen.add(cursor);
  }
  throw Error("Workflow roster exceeded its bounded page count");
}

function metadata({runId, workflowName, deploymentId, status, createdAt, completedAt, updatedAt}) {
  assert.match(runId, /^wrun_[A-Za-z0-9_-]+$/);
  assert.match(deploymentId, /^dpl_[A-Za-z0-9]+$/);
  assert.ok(workflowName && createdAt && updatedAt);
  return { runId, workflowName, deploymentId, status, createdAt, updatedAt, completedAt };
}

if (operation === "open") {
  for (const status of ["pending", "running"]) {
    await pages(status, pagination => world.runs.list({status, resolveData: "none", pagination}),
      () => {}, row => { assert.equal(row.status, status); return metadata(row); }, 10);
  }
} else if (operation === "active") {
  assert.ok(Number(since) < Number(until) && Number(until) <= Date.now());
  const from = new Date(Number(since)), to = new Date(Number(until));
  await pages("active", pagination => world.analytics.runs.list({startTime: from.toISOString(), endTime: to.toISOString(), pagination}),
    page => {
      assert.ok(page.pageInfo && new Date(page.pageInfo.currentWindowStart) <= from);
    }, metadata, 100);
} else if (operation === "terminal") {
  const ids = JSON.parse(await readFile(join(directory, "lookup.json"), "utf8"));
  assert.ok(Array.isArray(ids) && ids.length <= 200);
  for (const id of ids) {
    assert.match(id, /^wrun_[A-Za-z0-9_-]+$/);
    const run = metadata(await world.runs.get(id, {resolveData:"none"}));
    assert.equal(run.runId, id);
    // For the native drain witness only the terminal event is needed.
    const events = await world.events.list({runId:id,resolveData:"none",pagination:{limit:10,sortOrder:"desc"}});
    await persist(id + ".json", {run, events:events.data.map(({runId,eventType,eventId,createdAt})=>({runId,eventType,eventId,createdAt}))});
  }
} else throw Error("Unknown Tulsa workflow roster operation");
