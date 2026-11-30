import { Schema } from "effect";
import {
  firstDigest,
  hashText,
  stagedDigest,
  stagedOutput,
  type StageResult,
} from "./chesterfield-stage.ts";

type Read = (request: Request) => Promise<Response>;

type Receipt = { bytes: ArrayBuffer; headers: Headers; status: number };

type Batch = {
  seal: string;
  state: string | null;
  rows: readonly Schema.Json[];
  digest: string;
  accepted: number;
  result: StageResult;
};

type Run = {
  batches: Batch[];
  claim: { lease: string; until: number } | null;
  sources: Map<string, Promise<Receipt>>;
  spent: number;
  totalSpent: number;
};

const runs = new Map<string, Run>();
const conflict = () => new Response(null, { status: 409 });

const newRun = (): Run => ({
  batches: [],
  claim: null,
  sources: new Map(),
  spent: 0,
  totalSpent: 0,
});

// This loopback service stands in for a serialized, per-run durable coordinator.
// The Worker holds a receipt. The coordinator owns staged rows and native read charges.
export async function chesterfieldStageOrigin(request: Request, native: Read) {
  const path = new URL(request.url).pathname;

  const match =
    /^\/chesterfield\/state\/([a-zA-Z0-9_-]{1,96})\/(0|[1-9]\d{0,4})\/(begin|commit|abort|native\/(?:session|newest|(?:page|photo|models)\/\d+))$/.exec(
      path,
    );

  if (!match?.[1] || !match[2] || !match[3]) return new Response(null, { status: 400 });
  const [, runId, rawOrdinal, operation] = match;
  const ordinal = Number(rawOrdinal);
  const parent = request.headers.get("x-prior");
  let run = runs.get(runId);

  if (!run) {
    if (operation !== "begin" || ordinal !== 0 || parent !== firstDigest) return conflict();
    run = newRun();
    runs.set(runId, run);
  }

  const prior = run.batches[ordinal - 1];

  if (
    ordinal > run.batches.length ||
    (ordinal > 0 && (!prior || prior.state === null)) ||
    parent !== (prior?.seal ?? firstDigest)
  )
    return conflict();
  const old = run.batches[ordinal];

  if (operation === "begin" && request.method === "POST") {
    if (old)
      return Response.json({
        kind: "committed",
        result: {
          ...old.result,
          discoveryCalls: 0,
          pageCalls: 0,
          photoCalls: 0,
          pageBytes: 0,
          photoBytes: 0,
          largestPage: 0,
          largestPhoto: 0,
          staged: 0,
          readCallbacks: 0,
          chargedSourceCalls: 0,
          chargedSourceCallsTotal: run.totalSpent,
          replayed: true,
          storageCallbacks: 1,
        },
      });

    if (run.claim && run.claim.until > Date.now()) return conflict();
    const lease = crypto.randomUUID();
    run.claim = { lease, until: Date.now() + 180_000 };

    return Response.json({ kind: "lease", lease, state: prior?.state ?? null });
  }

  const isOwner = () =>
    !old &&
    run.claim !== null &&
    run.claim.lease === request.headers.get("x-claim") &&
    run.claim.until > Date.now() &&
    run.batches.length === ordinal;

  if (!isOwner()) return conflict();

  if (operation === "abort" && request.method === "POST") {
    run.claim = null;

    return new Response(null, { status: 204 });
  }

  if (operation.startsWith("native/") && request.method === "GET") {
    const key = operation.slice(7);
    let pending = run.sources.get(key);

    if (!pending) {
      if (run.spent >= 32) return new Response(null, { status: 429 });
      run.spent++;
      run.totalSpent++;
      pending = Promise.resolve()
        .then(() => native(new Request("https://fixture.invalid/chesterfield/" + key)))
        .then(async (response) => ({
          bytes: await response.arrayBuffer(),
          headers: response.headers,
          status: response.status,
        }))
        .catch(() => ({ bytes: new ArrayBuffer(0), headers: new Headers(), status: 502 }));
      run.sources.set(key, pending);
    }

    // A lost Worker response reuses these immutable bytes for this ordinal.
    // Expired claims cannot evict or replace another attempt's receipt.
    const receipt = await pending;

    if (receipt.status < 200 || receipt.status >= 300)
      return new Response(
        "The charged native receipt failed (HTTP " +
          receipt.status +
          "). Reconcile the recorded attempt and shared cooldown before a new run.",
        { status: 503, headers: { "x-chesterfield-reconcile": "required" } },
      );

    return new Response(receipt.bytes, { status: receipt.status, headers: receipt.headers });
  }

  if (operation !== "commit" || request.method !== "POST")
    return new Response(null, { status: 405 });
  const body = await request.text();

  const output = Schema.decodeUnknownSync(stagedOutput)(JSON.parse(body), {
    onExcessProperty: "error",
  });

  if (!isOwner()) return conflict();
  const { rows, state, ...summary } = output;
  const seed = prior?.digest ?? firstDigest;
  const digest = stagedDigest(seed, rows);
  const accepted = (prior?.accepted ?? 0) + rows.length;

  if (
    output.staged !== rows.length ||
    (output.publicationDigest !== undefined && output.publicationDigest !== digest) ||
    (output.accepted !== undefined && output.accepted !== accepted)
  )
    return conflict();

  if (state === null) {
    // Re-read the committed batches at release, independently of the supplied census cursor.
    let total = 0,
      checked = firstDigest;

    for (const batch of run.batches) {
      total += batch.rows.length;
      checked = stagedDigest(checked, batch.rows);
    }

    if (
      total + rows.length !== output.accepted ||
      stagedDigest(checked, rows) !== output.publicationDigest
    )
      return conflict();
  }

  const seal = hashText(JSON.stringify([runId, ordinal, parent, hashText(body)]));

  const token =
    state === null ? null : JSON.stringify({ run: runId, ordinal: ordinal + 1, prior: seal });

  const result: StageResult = {
    ...summary,
    state: token,
    checkpointBytes: Buffer.byteLength(state ?? ""),
    storageCallbacks: 2,
    chargedSourceCalls: run.spent,
    chargedSourceCallsTotal: run.totalSpent,
    replayed: false,
  };

  run.batches.push({ seal, state, rows, digest, accepted, result });
  run.sources.clear();
  run.spent = 0;
  run.claim = null;

  return Response.json(result);
}
