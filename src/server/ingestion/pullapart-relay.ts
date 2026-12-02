import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { configuredCrawlBudget } from "./crawl-permit";
import { crawlTraffic, type fetchCrawlDocument } from "./crawl-traffic";
import {
  configuredPullapartPair,
  pullapartUuid,
  type PullapartPair,
} from "./pullapart-pair";
import { pullapartRouteFor } from "./pullapart-permit";

const sha = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
type Checkpoint = { locationId: number; makeId: number };
type Run = {
  id: string;
  source: string;
  status: string;
  stage: string;
  activeSlot: number | null;
  scheduleKey: string | null;
  startedAt: Date;
  workflowRunId: string | null;
};
type Context = PullapartPair & {
  workflowRunId: string;
  checkpoint: Checkpoint;
};
const active = new AsyncLocalStorage<Context>();
const utcDay = () => new Date().toISOString().slice(0, 10);
const mismatch = () =>
  Error(
    "Pull-A-Part joint receipt does not match the requested document. Preserve the ordinary checkpoint.",
  );

export async function withPullapartRelay<T>(
  pair: PullapartPair,
  cursor: Checkpoint,
  workflowRunId: string | undefined,
  run: Run,
  work: () => Promise<T>,
) {
  const policy = configuredPullapartPair();
  const { locationId, makeId } = cursor;
  if (
    policy?.day !== pair.day ||
    policy.workerRunId !== pair.workerRunId ||
    utcDay() !== pair.day ||
    run.startedAt.toISOString().slice(0, 10) !== pair.day ||
    run.scheduleKey !== pair.day ||
    run.source !== "pullapart" ||
    run.status !== "running" ||
    run.stage !== "sources" ||
    run.activeSlot !== 1 ||
    run.id !== pair.ordinaryRunId ||
    !workflowRunId ||
    !/^wrun_[A-Za-z0-9_-]{1,120}$/.test(workflowRunId) ||
    run.workflowRunId !== workflowRunId ||
    !(
      (locationId === 0 && makeId === 0) ||
      (Number.isSafeInteger(locationId) &&
        locationId > 0 &&
        Number.isSafeInteger(makeId) &&
        makeId > 0)
    )
  )
    throw Error(
      "Pull-A-Part paired checkpoint is outside its enrolled day or Workflow. Reconcile the original run before resuming.",
    );
  return active.run(
    { ...pair, workflowRunId, checkpoint: { locationId, makeId } },
    work,
  );
}

async function verifiedBody(
  response: Response,
  status: string | null,
  signal: AbortSignal,
) {
  const length = response.headers.get("content-length");
  if (
    length === null ||
    !/^(0|[1-9]\d*)$/.test(length) ||
    Number(length) > 8 * 1024 * 1024 ||
    (status === "404") !== (length === "0") ||
    response.headers.has("content-range") ||
    response.headers.has("content-encoding") ||
    response.headers.get("content-type")?.split(";")[0] !== "application/json"
  )
    throw mismatch();
  const bytes = Buffer.alloc(Number(length));
  const reader = response.body?.getReader();
  let offset = 0;
  if (reader) {
    const abort = () => {
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        if (offset + part.value.length > bytes.length) throw mismatch();
        bytes.set(part.value, offset);
        offset += part.value.length;
      }
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener("abort", abort);
      try {
        await reader.cancel();
      } finally {
        reader.releaseLock();
      }
    }
  }
  if (
    offset !== bytes.length ||
    sha(bytes) !== response.headers.get("x-joint-sha256")
  )
    throw mismatch();
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return bytes;
}

function relayDispatch(context: Context): typeof fetchCrawlDocument {
  return async (url, init, yard) => {
    const budget = configuredCrawlBudget();
    if (!budget || !init.signal)
      throw Error(
        "Pull-A-Part paired dispatch requires the private CrawlBudget configuration and a request deadline.",
      );
    const { attempt, locator } = pullapartRouteFor(url, init, yard);
    const { wire } = attempt;
    const { day, ordinaryRunId, workerRunId, workflowRunId, checkpoint } =
      context;
    const requestHash = sha(
      JSON.stringify([
        "pullapart/v1",
        day,
        locator.kind,
        yard ?? null,
        wire.method,
        url,
        wire.method === "POST" ? wire.body : null,
      ]),
    );
    const body = JSON.stringify({
      source: "pullapart",
      day,
      ordinaryRunId,
      workerRunId,
      workflowRunId,
      checkpoint,
      locator,
      requestHash,
    });
    const signal = AbortSignal.any([init.signal, AbortSignal.timeout(30_000)]);
    const endpoint = budget.origin + "/v1/vercel/pullapart/document";
    for (;;) {
      signal.throwIfAborted();
      if (utcDay() !== day)
        throw Error(
          "Pull-A-Part UTC day ended while waiting for matched demand.",
        );
      const response = await crawlTraffic.exit(() =>
        fetch(endpoint, {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          headers: {
            authorization: "Bearer " + budget.key,
            "content-type": "application/json",
            "accept-encoding": "identity",
          },
          body,
          signal,
        }),
      );
      try {
        if (response.redirected || (response.url && response.url !== endpoint))
          throw mismatch();
        if (response.status === 202) {
          await response.body?.cancel();
          await delay(2000, undefined, { signal });
          continue;
        }
        if (response.status === 409)
          throw Error(
            "Pull-A-Part joint demand was fenced. Preserve the ordinary checkpoint.",
          );
        if (response.status !== 200)
          throw Error(
            "Pull-A-Part private relay returned HTTP " +
              response.status +
              ". Preserve the ordinary checkpoint.",
          );
        const h = response.headers;
        const status = h.get("x-joint-native-status");
        const observed = h.get("x-joint-observed-at") ?? "";
        const at = Date.parse(observed);
        if (
          h.get("x-joint-day") !== day ||
          h.get("x-joint-source") !== "pullapart" ||
          h.get("x-joint-ordinary-run") !== ordinaryRunId ||
          h.get("x-joint-workflow-run") !== workflowRunId ||
          h.get("x-joint-worker-run") !== workerRunId ||
          !pullapartUuid.safeParse(h.get("x-joint-attempt")).success ||
          h.get("x-joint-request-sha256") !== requestHash ||
          h.get("x-joint-target-sha256") !== sha(url) ||
          !Number.isFinite(at) ||
          new Date(at).toISOString() !== observed ||
          observed.slice(0, 10) !== day ||
          at > Date.now() ||
          !(
            status === "200" ||
            (status === "404" &&
              (locator.kind === "image" || locator.kind === "detail"))
          )
        )
          throw mismatch();
        const bytes = await verifiedBody(response, status, signal);
        return new Response(bytes, {
          status: Number(status),
          headers: { "content-type": "application/json" },
        });
      } finally {
        await response.body?.cancel();
      }
    }
  };
}

export function currentPullapartRelay() {
  const context = active.getStore();
  if (context) return relayDispatch(context);
  if (configuredPullapartPair()?.day === utcDay())
    throw Error(
      "Pull-A-Part paired day requires the enrolled ordinary checkpoint before any request.",
    );
  return undefined;
}
