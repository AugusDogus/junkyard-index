import { createHash } from "node:crypto";
import { z } from "zod/v4";

const name = z.string().min(1);
const attempt = z.int().positive().nullish();
const chunk = "step//./src/workflows/vehicle-steps//runDurableSourceChunkStep";
const step = z.object({
  runId: name,
  deploymentId: name.nullish(),
  stepId: name,
  stepName: name,
  status: name,
  attempt,
});
const event = z.object({
  runId: name,
  deploymentId: name,
  eventType: name,
  eventId: name,
  correlationId: name.nullish(),
  stepName: name.nullish(),
  createdAt: z.iso.datetime(),
  attempt,
  eventData: z.object({ attempt, stepName: name.nullish() }).nullish(),
});
type Event = z.infer<typeof event>;
export const workflowListings = z.object({
  deploymentId: name,
  stepsSha256: z.string().regex(/^[0-9a-f]{64}$/),
  eventsSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

function decode(bytes: Uint8Array, digest: string): unknown {
  if (createHash("sha256").update(bytes).digest("hex") !== digest)
    throw Error(
      "Vercel workflow listing differs from the owner's original-byte digest.",
    );
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function checkAttempt(e: Event, ordinal: number) {
  for (const number of [e.attempt, e.eventData?.attempt])
    if (typeof number === "number" && number !== ordinal)
      throw Error(
        "Vercel explicit attempt differs from its step_started history: " +
          e.eventId,
      );
}

function chunkAttempts(s: z.infer<typeof step>, events: Event[]) {
  const byType = (type: string) =>
    events
      .filter((e) => e.eventType === type)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const starts = byType("step_started"),
    retries = byType("step_retrying");
  const terminals = events.filter(
    (e) => e.eventType === "step_completed" || e.eventType === "step_failed",
  );
  const terminal = terminals[0];
  if (
    !starts.length ||
    retries.length !== starts.length - 1 ||
    terminals.length !== 1 ||
    !terminal ||
    terminal.eventType !== "step_" + s.status ||
    (typeof s.attempt === "number" && s.attempt !== starts.length)
  )
    throw Error(
      "Missing or inconsistent Vercel chunk attempt history: " + s.stepId,
    );
  checkAttempt(terminal, starts.length);
  return starts.map((start, i) => {
    const at = Date.parse(start.createdAt),
      next = starts[i + 1],
      retry = retries[i];
    if (at > Date.parse(terminal.createdAt))
      throw Error("Chunk starts after its terminal event: " + s.stepId);
    if (retry && next) {
      const retryAt = Date.parse(retry.createdAt),
        nextAt = Date.parse(next.createdAt);
      if (at === nextAt || retryAt < at || retryAt > nextAt)
        throw Error("Ambiguous Vercel chunk retry chronology: " + s.stepId);
      checkAttempt(retry, i + 1);
    }
    checkAttempt(start, i + 1);
    return { stepId: s.stepId, attempt: i + 1 };
  });
}

/** Production CLI --all metadata arrays. A step row alone cannot establish an execution count. */
export function pypWorkflowAttempts(
  run: string,
  pin: z.infer<typeof workflowListings>,
  stepBytes: Uint8Array,
  eventBytes: Uint8Array,
) {
  const steps = z.array(step).parse(decode(stepBytes, pin.stepsSha256));
  const events = z.array(event).parse(decode(eventBytes, pin.eventsSha256));
  const byId = new Map(steps.map((s) => [s.stepId, s]));
  if (
    byId.size !== steps.length ||
    steps.some(
      (s) =>
        s.runId !== run ||
        (typeof s.deploymentId === "string" &&
          s.deploymentId !== pin.deploymentId),
    ) ||
    new Set(events.map((e) => e.eventId)).size !== events.length
  )
    throw Error("Duplicate or foreign Vercel step or event identity.");
  const chunks = new Map(
    steps
      .filter((s) => s.stepName === chunk)
      .map((s) => [s.stepId, new Array<Event>()]),
  );
  const opened = events.filter((e) => e.eventType === "run_created");
  const closed = events.filter((e) => e.eventType === "run_completed");
  const first = opened[0],
    last = closed[0];
  if (
    opened.length !== 1 ||
    closed.length !== 1 ||
    !first ||
    !last ||
    !chunks.size
  )
    throw Error("Vercel listings lack the complete source workflow.");
  const from = Date.parse(first.createdAt),
    until = Date.parse(last.createdAt);
  for (const e of events) {
    if (e.runId !== run || e.deploymentId !== pin.deploymentId)
      throw Error("Vercel event belongs to a different run or deployment.");
    const at = Date.parse(e.createdAt);
    if (at < from || at > until)
      throw Error("Vercel event falls outside the source workflow.");
    if (e.eventType === "run_cancelled" || e.eventType === "run_failed")
      throw Error("Vercel source workflow did not complete successfully.");
    if (!e.eventType.startsWith("step_")) continue;
    const s = e.correlationId && byId.get(e.correlationId);
    if (
      !s ||
      [e.stepName, e.eventData?.stepName].some(
        (n) => typeof n === "string" && n !== s.stepName,
      )
    )
      throw Error(
        "Vercel step event has no matching step identity: " + e.eventId,
      );
    chunks.get(s.stepId)?.push(e);
  }
  return steps.flatMap((s) => {
    const history = chunks.get(s.stepId);
    return history ? chunkAttempts(s, history) : [];
  });
}
