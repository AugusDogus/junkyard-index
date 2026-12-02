import { pypWorkflowAttempts, workflowListings } from "./pyp-workflow-attempts";
import { verifyPypCooldownLedger } from "./pyp-cooldown-ledger";
import { pypHost, verifyPypTrafficArchive } from "./pyp-ordinary-traffic";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.int().nonnegative();
const id = z.uuidv4();
const day = z.iso.date();
const piece = z.object({ key: z.string(), bytes: count, sha256: digest });
const step = z.object({
  stepId: z.string().min(1),
  attempt: z.int().positive(),
});
const ref = z.object({ attemptId: id, receivedAt: count });
const manifest = z.object({
  source: z.literal("pyp"),
  runId: id,
  day,
  chunks: z
    .array(
      z.object({
        directory: ref,
        pages: z
          .array(z.object({ yard: z.string().min(1), page: count, body: ref }))
          .min(1),
      }),
    )
    .min(1),
});
const call = z.object({
  attemptId: id,
  host: pypHost,
  yard: z.string().min(1).nullable(),
  page: count.nullable(),
  startedAt: count,
  finishedAt: count,
  requestBytes: count.nullable(),
  status: z.int().min(200).max(599).nullable(),
  challenge: z.boolean(),
  retryAfter: z.string().max(256).nullable(),
  failed: z.boolean(),
  physical: z.enum(["sent", "unsent"]),
});
const receipt = step.extend({
  source: z.literal("pyp"),
  version: z.literal(1),
  runId: id,
  day,
  invocation: id,
  overflow: z.literal(0),
  calls: z.array(call).max(256),
});
const stepKey = (run: string, value: z.infer<typeof step>) =>
  hash(JSON.stringify([run, value.stepId, value.attempt]));
const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

const close = z.object({
  runId: id,
  day,
  manifestSha256: digest,
  pages: count,
  workflowRunId: z.string().min(1),
  expectedWorker: z.object({ instanceId: z.string(), result: piece }),
});
const roster = z.object({
  runId: id,
  day,
  workflowRunId: z.string().min(1),
  workerVersionId: z.string().min(1),
  listings: workflowListings,
  steps: z.array(step).min(1).optional(),
});
const worker = z.object({
  versionId: z.string().min(1),
  status: z.literal("complete"),
  success: z.literal(true),
  params: z.object({ day, runId: id, manifestSha256: digest }),
  output: z.object({ manifestSha256: digest, result: piece }),
  step_count: count,
  steps: z.array(
    z.object({
      name: z.string(),
      success: z.literal(true),
      type: z.literal("step"),
      output: z.string().transform((json) => piece.parse(JSON.parse(json))),
    }),
  ),
});
const result = z.object({
  manifestSha256: digest,
  pages: z.array(z.object({ piece })),
});

function requireEvidence(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

export function judgePypField(files: {
  close: unknown;
  roster: unknown;
  workflowSteps: Uint8Array;
  workflowEvents: Uint8Array;
  receipts: unknown;
  instance: unknown;
  manifest: Uint8Array;
  result: Uint8Array;
  ordinary: Uint8Array;
  ordinaryManifest: unknown;
  cloudflare: Uint8Array;
  cloudflareManifest: unknown;
  ledger: Uint8Array;
  ledgerManifest: unknown;
}) {
  const source = close.parse(files.close);
  const history = roster.parse(files.roster);
  const deployed = worker.parse(files.instance);
  const expected = source.expectedWorker;
  const text = new TextDecoder("utf-8", { fatal: true });
  const raw = manifest.parse(JSON.parse(text.decode(files.manifest)));
  const staged = result.parse(JSON.parse(text.decode(files.result)));
  requireEvidence(
    hash(files.manifest) === source.manifestSha256 &&
      raw.runId === source.runId &&
      raw.day === source.day &&
      history.workflowRunId === source.workflowRunId &&
      history.workerVersionId === deployed.versionId &&
      history.runId === source.runId &&
      history.day === source.day,
    "Source close, immutable manifest and native step roster differ.",
  );
  requireEvidence(
    expected.instanceId === "pyp-" + raw.day + "-" + raw.runId &&
      deployed.params.runId === raw.runId &&
      deployed.params.day === raw.day &&
      [
        deployed.params.manifestSha256,
        deployed.output.manifestSha256,
        staged.manifestSha256,
      ].every((v) => v === source.manifestSha256) &&
      isDeepStrictEqual(deployed.output.result, expected.result) &&
      files.result.byteLength === expected.result.bytes &&
      hash(files.result) === expected.result.sha256 &&
      expected.result.key ===
        "staging/pyp/" + raw.day + "/" + raw.runId + "/result.json",
    "Cloudflare Workflow or independent R2 result differs from the ordinary replay.",
  );
  const steps = new Map(deployed.steps.map((s) => [s.name, s.output]));
  requireEvidence(
    deployed.step_count === source.pages &&
      deployed.steps.length === source.pages &&
      steps.size === source.pages &&
      staged.pages.length === source.pages &&
      staged.pages.every((p, i) =>
        isDeepStrictEqual(steps.get("pyp-page-" + i + "-1"), p.piece),
      ),
    "Worker history lacks the exact output of every winning page step.",
  );

  const attempts = pypWorkflowAttempts(
    source.workflowRunId,
    history.listings,
    files.workflowSteps,
    files.workflowEvents,
  );
  const pending = new Set(attempts.map((s) => stepKey(raw.runId, s)));
  if (history.steps) {
    const projected = new Set(history.steps.map((s) => stepKey(raw.runId, s)));
    requireEvidence(
      projected.size === history.steps.length &&
        projected.size === pending.size &&
        [...projected].every((k) => pending.has(k)),
      "Projected roster differs from Vercel step_started events.",
    );
  }
  const calls = new Map<
    string,
    { step: string; index: number; call: z.infer<typeof call> }
  >();
  const receipts = z
    .array(z.object({ pathname: z.string(), body: receipt }))
    .parse(files.receipts);
  let sameStepRepeatSends = 0;
  const counts = new Map<string | null, number>();
  const start = Date.parse(raw.day + "T00:00:00Z");
  const stores = new Set(raw.chunks.flatMap((c) => c.pages.map((p) => p.yard)));
  for (const { pathname, body } of receipts) {
    const key = stepKey(raw.runId, body);
    requireEvidence(
      body.runId === raw.runId &&
        body.day === raw.day &&
        pending.delete(key) &&
        pathname ===
          "rewrite/pyp/physical/v1/" +
            raw.day +
            "/" +
            key +
            "/" +
            body.invocation +
            ".json",
      "Missing, duplicated or foreign native step receipt.",
    );
    const targets = new Set<string>();
    for (const [index, c] of body.calls.entries()) {
      requireEvidence(
        !calls.has(c.attemptId) &&
          c.startedAt >= start &&
          c.startedAt <= c.finishedAt &&
          c.finishedAt < start + 86400000 &&
          (c.yard === null) === (c.page === null) &&
          (c.yard === null || stores.has(c.yard)),
        "Curl call has an ambiguous route, identity or time interval.",
      );
      if (c.physical === "unsent")
        requireEvidence(
          c.failed &&
            !c.challenge &&
            c.requestBytes === 0 &&
            c.status === null &&
            c.retryAfter === null,
          "Unsent curl call contradicts its transfer evidence.",
        );
      else {
        if (
          c.status === null &&
          (!c.failed || c.challenge || c.retryAfter !== null)
        )
          throw Error("Unanswered PYP send contradicts its outcome.");
        counts.set(c.yard, (counts.get(c.yard) ?? 0) + 1);
        const target = JSON.stringify([c.yard, c.page]);
        if (targets.has(target)) sameStepRepeatSends++;
        targets.add(target);
      }
      calls.set(c.attemptId, { step: key, index, call: c });
    }
  }
  requireEvidence(
    !pending.size,
    "Native step roster exceeds retained receipts.",
  );
  const winning = new Set<string>();
  const winningSteps = new Set<string>();
  for (const part of raw.chunks) {
    const owner = calls.get(part.directory.attemptId)?.step;
    requireEvidence(
      owner !== undefined && !winningSteps.has(owner),
      "Winning chunks lack distinct native source steps.",
    );
    winningSteps.add(owner);
    let prior = -1;
    for (const [body, yard, page] of [
      [part.directory, null, null] as const,
      ...part.pages.map((p) => [p.body, p.yard, p.page] as const),
    ]) {
      const hit = calls.get(body.attemptId);
      requireEvidence(
        hit !== undefined &&
          !winning.has(body.attemptId) &&
          hit.step === owner &&
          hit.index > prior &&
          hit.call.physical === "sent" &&
          !hit.call.failed &&
          !hit.call.challenge &&
          hit.call.status === 200 &&
          hit.call.finishedAt === body.receivedAt &&
          hit.call.yard === yard &&
          hit.call.page === page,
        "Winning PYP body differs from its physical curl attempt.",
      );
      winning.add(body.attemptId);
      prior = hit.index;
    }
  }
  const sends = [...calls.values()].flatMap(({ call }) =>
    call.physical === "sent" ? [call] : [],
  );
  return {
    day: raw.day,
    runId: raw.runId,
    ordinaryReports: verifyPypTrafficArchive(
      "vercel",
      raw.day,
      sends,
      files.ordinary,
      files.ordinaryManifest,
    ),
    cloudflareReports: verifyPypTrafficArchive(
      "cloudflare",
      raw.day,
      [],
      files.cloudflare,
      files.cloudflareManifest,
    ),
    sharedLedger: verifyPypCooldownLedger(
      { ...source, deploymentId: history.listings.deploymentId },
      stores,
      [...calls.values()].map(({ call }) => call),
      files.ledger,
      files.ledgerManifest,
    ),
    sameStepRepeatSends,
    additionalPhysicalSends: sends.length - winning.size,
    sourceSteps: receipts.length,
    workerSteps: steps.size,
    workflowVersion: deployed.versionId,
    winningResponses: winning.size,
    host: "www.pyp.com",
    hosts: Object.fromEntries(
      pypHost.options.map((h) => [h, sends.filter((s) => s.host === h).length]),
    ),
    physicalSends: [...counts.values()].reduce((a, b) => a + b, 0),
    directorySends: counts.get(null) ?? 0,
    stores: [...stores].map((yard) => ({ yard, sends: counts.get(yard) ?? 0 })),
    liveGateDays: 0,
  };
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw Error("Pass the private PYP readback directory.");
  const read = async (name: string, maxBytes = 16 * 1024 * 1024) => {
    const bytes = await Bun.file(join(dir, name))
      .slice(0, maxBytes + 1)
      .bytes();
    requireEvidence(
      bytes.length > 0 && bytes.length <= maxBytes,
      "Missing or oversized " + name,
    );
    return bytes;
  };
  const json = async (name: string): Promise<unknown> =>
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(await read(name)),
    );
  console.log(
    JSON.stringify(
      judgePypField({
        close: await json("close.json"),
        ordinary: await read("ordinary.json", 112 * 1024 * 1024),
        cloudflare: await read("cloudflare.json", 112 * 1024 * 1024),
        cloudflareManifest: await json("cloudflare.json.manifest.json"),
        ledger: await read("ledger.json"),
        ledgerManifest: await json("ledger.json.manifest.json"),
        ordinaryManifest: await json("ordinary.json.manifest.json"),
        roster: await json("roster.json"),
        workflowSteps: await read("workflow-steps.original.json"),
        workflowEvents: await read("workflow-events.original.json"),
        receipts: await json("receipts.json"),
        instance: await json("instance.json"),
        manifest: await read("manifest.json"),
        result: await read("result.json"),
      }),
    ),
  );
}
