import { createHash } from "node:crypto";
import { Schema } from "effect";

export const hashText = (text: string) => createHash("sha256").update(text).digest("hex");
export const firstDigest = "0".repeat(64);

export function stagedDigest(seed: string, rows: readonly Schema.Json[]) {
  let digest = seed;

  for (const row of rows) digest = hashText(digest + JSON.stringify(row));

  return digest;
}

const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const runId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,96}$/));
export const stageToken = Schema.Struct({ run: runId, ordinal: Schema.Natural, prior: hash });

export type StageToken = typeof stageToken.Type;

const n = Schema.Natural;

const measurements = {
  discoveryCalls: n,
  pageCalls: n,
  photoCalls: n,
  pageBytes: n,
  photoBytes: n,
  largestPage: n,
  largestPhoto: n,
  staged: n,
  readCallbacks: n,
  accepted: Schema.optionalKey(n),
  rejected: Schema.optionalKey(n),
  repeats: Schema.optionalKey(n),
  publicationDigest: Schema.optionalKey(hash),
};

export const stagedOutput = Schema.Struct({
  ...measurements,
  state: Schema.NullOr(Schema.String),
  rows: Schema.Array(Schema.Json),
});

export type StagedOutput = typeof stagedOutput.Type;

const stageResult = Schema.Struct({
  ...measurements,
  state: Schema.NullOr(Schema.String),
  storageCallbacks: n,
  chargedSourceCalls: n,
  chargedSourceCallsTotal: n,
  checkpointBytes: n,
  replayed: Schema.Boolean,
});

export type StageResult = typeof stageResult.Type;

const lease = Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/));

const leaseReply = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("lease"), lease, state: Schema.NullOr(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("committed"), result: stageResult }),
]);

type Read = (request: Request) => Promise<Response>;

export async function runOrdinal(
  read: Read,
  token: StageToken,
  work: (read: Read, previous: string | null) => Promise<StagedOutput>,
): Promise<StageResult> {
  const base =
    "https://fixture.invalid/chesterfield/state/" + token.run + "/" + token.ordinal + "/";

  const call = async (operation: string, body: string, claim = "") => {
    const response = await read(
      new Request(base + operation, {
        method: "POST",
        body,
        headers: { "x-prior": token.prior, "x-claim": claim },
      }),
    );

    if (!response.ok)
      throw new Error("Chesterfield stage " + operation + " returned " + response.status + ".");

    return response;
  };

  const acquired = Schema.decodeUnknownSync(leaseReply)(await (await call("begin", "")).json());

  if (acquired.kind === "committed") return acquired.result;

  const reader: Read = (request) => {
    const path = new URL(request.url).pathname;

    if (!path.startsWith("/chesterfield/"))
      throw new Error("Unexpected Chesterfield fixture path.");

    return read(
      new Request(request, {
        headers: {
          "x-stage-run": token.run,
          "x-stage-ordinal": String(token.ordinal),
          "x-prior": token.prior,
          "x-claim": acquired.lease,
        },
      }),
    );
  };

  let output: StagedOutput;

  try {
    output = await work(reader, acquired.state);
  } catch (error) {
    await call("abort", "", acquired.lease);
    throw error;
  }

  // If the commit reply is lost the next begin returns the same stored result.
  return Schema.decodeUnknownSync(stageResult)(
    await (await call("commit", JSON.stringify(output), acquired.lease)).json(),
  );
}
