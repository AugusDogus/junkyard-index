import { createHash } from "node:crypto";
import { z } from "zod/v4";
import { pypHost, type PypSend } from "./pyp-ordinary-traffic";

const ms = z.int().nonnegative();
const positive = z.int().positive();
const custody = z.strictObject({
  day: z.iso.date(),
  from: z.iso.datetime(),
  until: z.iso.datetime(),
  capturedAt: z.iso.datetime(),
  aliases: z.array(pypHost),
  stacks: z.array(z.enum(["vercel", "cloudflare"])),
  attempts: ms,
  rawSha256: z.string().regex(/^[a-f0-9]{64}$/),
  unresolvedDeliveries: z.literal(0),
  pendingAtOpen: z.literal(0),
  pendingAtClose: z.literal(0),
});
const policy = z.strictObject({
  dailyLimit: positive,
  pacingMs: positive,
  blockMs: positive,
  openingNextSendAt: ms,
  closingNextSendAt: ms,
});
const owner = z.strictObject({
  stack: z.literal("vercel"),
  source: z.literal("pyp"),
  runId: z.uuidv4(),
  deploymentId: z.string().min(1),
  workflowRunId: z.string().min(1),
});
const attempt = z.strictObject({
  id: z.uuidv4(),
  stack: z.enum(["vercel", "cloudflare"]),
  host: pypHost,
  yard: z.string().min(1).nullable(),
  admittedAt: ms,
  finishedAt: ms,
  outcome: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("unanswered") }),
    z.strictObject({ kind: z.literal("unsent") }),
    z.strictObject({
      kind: z.literal("response"),
      status: z.int().min(100).max(599),
      challenge: z.boolean(),
      retryAfter: z.string().max(256).nullable(),
    }),
  ]),
});
const ledger = z.strictObject({
  day: z.iso.date(),
  sender: owner,
  writerFrom: ms,
  writerUntil: ms,
  host: policy,
  stores: z.array(z.strictObject({ yard: z.string().min(1), policy })),
  attempts: z.array(attempt),
});

function blockingDeadline(header: string | null, at: number) {
  if (header === null) return at;
  const value = header.trim();
  const time = /^\d+$/.test(value)
    ? at + Number(value) * 1000
    : /^[a-z]{3,9}[ ,]/i.test(value)
      ? Date.parse(value)
      : NaN;
  if (!Number.isSafeInteger(time) || !Number.isFinite(new Date(time).getTime()))
    throw Error("Unresolved blocking Retry-After in the shared ledger.");
  return time;
}

function budget(value: z.infer<typeof policy>) {
  return { policy: value, next: value.openingNextSendAt, used: 0 };
}
function charge(
  scope: ReturnType<typeof budget>,
  row: z.infer<typeof attempt>,
  blockedUntil: number | null,
) {
  if (row.admittedAt < scope.next || ++scope.used > scope.policy.dailyLimit)
    throw Error(
      "PYP attempt exceeds a shared daily limit, pacing interval or cooldown: " +
        row.id,
    );
  scope.next = Math.max(
    row.finishedAt + scope.policy.pacingMs,
    blockedUntil === null
      ? 0
      : Math.max(blockedUntil, row.finishedAt + scope.policy.blockMs),
  );
}

export function verifyPypCooldownLedger(
  source: {
    day: string;
    runId: string;
    workflowRunId: string;
    deploymentId: string;
  },
  stores: ReadonlySet<string>,
  calls: readonly (PypSend & {
    physical: "sent" | "unsent";
    retryAfter: string | null;
  })[],
  bytes: Uint8Array,
  manifest: unknown,
) {
  const proof = custody.parse(manifest);
  const saved = ledger.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
  const start = Date.parse(source.day + "T00:00:00Z"),
    end = start + 86400000;
  if (
    saved.day !== source.day ||
    proof.day !== saved.day ||
    proof.aliases.length !== 4 ||
    new Set(proof.aliases).size !== 4 ||
    proof.stacks.length !== 2 ||
    new Set(proof.stacks).size !== 2 ||
    Date.parse(proof.from) !== start ||
    Date.parse(proof.until) !== end ||
    Date.parse(proof.capturedAt) < end + 800000 ||
    Date.parse(proof.capturedAt) > Date.now() ||
    createHash("sha256").update(bytes).digest("hex") !== proof.rawSha256 ||
    proof.attempts !== saved.attempts.length
  )
    throw Error("Incomplete shared PYP ledger custody for the UTC day.");
  if (
    saved.sender.runId !== source.runId ||
    saved.sender.deploymentId !== source.deploymentId ||
    saved.sender.workflowRunId !== source.workflowRunId ||
    saved.writerFrom < start ||
    saved.writerUntil > end ||
    saved.writerFrom >= saved.writerUntil
  )
    throw Error(
      "Shared writer window differs from the accepted ordinary workflow.",
    );
  const host = budget(saved.host);
  const yards = new Map(saved.stores.map((s) => [s.yard, budget(s.policy)]));
  if (
    yards.size !== saved.stores.length ||
    yards.size !== stores.size ||
    [...stores].some((y) => !yards.has(y))
  )
    throw Error("Missing, extra or duplicate store budget in PYP ledger.");
  const remaining = new Map(calls.map((s) => [s.attemptId, s]));
  let blocks = 0;
  for (const row of saved.attempts.sort(
    (a, b) => a.admittedAt - b.admittedAt,
  )) {
    const call = remaining.get(row.id);
    const response = row.outcome.kind === "response" ? row.outcome : null;
    if (
      !call ||
      row.stack !== "vercel" ||
      row.host !== call.host ||
      row.yard !== call.yard ||
      row.admittedAt < saved.writerFrom ||
      row.admittedAt > call.startedAt ||
      row.finishedAt < call.finishedAt ||
      row.finishedAt >= saved.writerUntil ||
      (row.outcome.kind === "unsent") !== (call.physical === "unsent") ||
      (response?.retryAfter ?? null) !== call.retryAfter ||
      (response?.status ?? null) !== call.status ||
      (response?.challenge ?? false) !== call.challenge
    )
      throw Error(
        "Shared attempt has no unique ordinary curl interval and outcome: " +
          row.id,
      );
    remaining.delete(row.id);
    const blocked =
      response &&
      (response.challenge ||
        response.status === 403 ||
        response.status === 429);
    const until = blocked
      ? blockingDeadline(response.retryAfter, row.finishedAt)
      : null;
    if (blocked) blocks++;
    charge(host, row, until);
    if (row.yard !== null) {
      const scope = yards.get(row.yard);
      if (!scope)
        throw Error("No shared budget for attempted store " + row.yard);
      charge(scope, row, until);
    }
  }
  if (remaining.size)
    throw Error(
      "Shared ledger omits a physical PYP send, retry, unanswered request or charged pre-send failure.",
    );
  for (const scope of [host, ...yards.values()])
    if (scope.next !== scope.policy.closingNextSendAt)
      throw Error(
        "Closing shared cooldown differs from the verified PYP attempts.",
      );
  return { attempts: saved.attempts.length, blocks };
}
