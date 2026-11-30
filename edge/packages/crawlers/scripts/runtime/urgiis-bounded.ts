import { Effect, Schema } from "effect";
import {
  advanceUrgiisCheckpoint,
  firstCheckpoint,
  UrgiisCheckpoint,
} from "../../src/urgiis/checkpoint.ts";
import { UrgiisEvidence } from "../../src/urgiis/evidence.ts";
import { readUrgiisEvidenceCensus } from "../../src/urgiis/census.ts";
import { URGIIS_TENANTS } from "../../src/urgiis/tenant.ts";
import { profiles, type Yard } from "./urgiis-fixture.ts";
import { publishUrgiisWorkload } from "./urgiis-publication.ts";

type Fetch = (request: Request) => Promise<Response>;

const Token = Schema.Struct({
  yard: Schema.Literals(["lambert", "norbs"]),
  run: Schema.String.check(Schema.isUUID()),
  ordinal: Schema.Natural,
  phase: Schema.Literals(["read", "snapshot"]),
});

type Token = typeof Token.Type;

function storage(read: Fetch, token: Token) {
  const base = `http://fixture.invalid/urgiis-storage/${token.yard}/${token.run}/`;

  async function get(key: string) {
    const response = await read(new Request(base + key));

    if (response.status === 404) return undefined;

    if (!response.ok)
      throw new Error("Cannot read saved IIS object " + key + " (HTTP " + response.status + ")");

    return response.text();
  }

  async function put(key: string, body: string) {
    const response = await read(new Request(base + key, { method: "PUT", body }));

    if (!response.ok)
      throw new Error(
        "Cannot append immutable IIS object " + key + " (HTTP " + response.status + ")",
      );
  }

  let receiptReads = 0;

  return {
    get,
    put,
    reserve: async (ordinal: number) => {
      const response = await read(new Request(base + "reservation-" + ordinal, { method: "POST" }));

      if (response.status === 409) return false;

      if (response.status !== 201)
        throw new Error(
          "Cannot reserve IIS ordinal " + ordinal + " (HTTP " + response.status + ")",
        );

      return true;
    },
    sealed: async (ordinal: number) => (await get("seal-" + ordinal)) === String(ordinal),
    seal: (ordinal: number) => put("seal-" + ordinal, String(ordinal)),
    read: async (ordinal: number) => {
      receiptReads++;
      const object = await get("receipt-" + ordinal);

      return object === undefined
        ? undefined
        : Schema.decodeUnknownSync(UrgiisEvidence)(JSON.parse(object));
    },
    append: (ordinal: number, receipt: UrgiisEvidence) =>
      put("receipt-" + ordinal, JSON.stringify(receipt)),
    receiptReads: () => receiptReads,
  };
}

async function advance(token: Token, read: Fetch) {
  const objects = storage(read, token);
  const tenant = URGIIS_TENANTS[token.yard];

  if (token.phase === "snapshot") {
    if (
      token.ordinal !== profiles[token.yard].documents ||
      (await objects.get("seal-" + token.ordinal)) !== String(token.ordinal)
    )
      throw new Error("Incomplete synthetic IIS census at publication");
    let ordinal = 0;

    const census = await Effect.runPromise(
      readUrgiisEvidenceCensus(tenant, () => objects.read(ordinal++)),
    );

    const publication = await publishUrgiisWorkload(token.yard, census);

    return {
      state: null,
      phase: "snapshot",
      nativeReads: 0,
      eofReads: 0,
      sourceRequests: 0,
      receiptReads: objects.receiptReads(),
      ...publication,
    };
  }

  const saved = await objects.get("checkpoint-" + token.ordinal);

  if (token.ordinal !== 0 && saved === undefined)
    throw new Error("Missing IIS checkpoint at ordinal " + token.ordinal);

  const checkpoint =
    saved === undefined
      ? firstCheckpoint
      : Schema.decodeUnknownSync(UrgiisCheckpoint)(JSON.parse(saved));

  if (checkpoint.ordinal !== token.ordinal) throw new Error("Saved IIS checkpoint ordinal changed");

  const step = await Effect.runPromise(
    advanceUrgiisCheckpoint(
      tenant,
      checkpoint,
      async (ordinal) => {
        const response = await read(
          new Request(`http://fixture.invalid/${token.yard}/complete/${ordinal}`),
        );

        if (response.status === 404) return undefined;
        const url = response.headers.get("x-native-url");

        if (!response.ok || !url)
          throw new Error("Missing native IIS source response at ordinal " + ordinal);

        return { url, html: await response.text() };
      },
      objects,
    ),
  );

  await objects.put("checkpoint-" + step.state.ordinal, JSON.stringify(step.state));

  const phase = step.complete ? "snapshot" : "read";

  return {
    state: JSON.stringify({ ...token, ordinal: step.state.ordinal, phase }),
    phase: "read",
    nativeReads: step.nativeReads,
    eofReads: step.eofReads,
    sourceRequests: step.nativeReads + step.eofReads,
    receiptReads: objects.receiptReads(),
    reused: step.reused,
    ordinal: step.state.ordinal,
  };
}

export function startUrgiisWorkload(yard: Yard, read: Fetch, runId: string) {
  return advance(
    Schema.decodeUnknownSync(Token)({ yard, run: runId, phase: "read", ordinal: 0 }),
    read,
  );
}

export function stepUrgiisWorkload(yard: Yard, read: Fetch, state: string, runId: string) {
  const token = Schema.decodeUnknownSync(Token)(JSON.parse(state));

  if (token.run !== runId) throw new Error("IIS resume token belongs to a different run");

  if (token.yard !== yard) throw new Error("IIS resume token belongs to a different yard");

  return advance(token, read);
}
