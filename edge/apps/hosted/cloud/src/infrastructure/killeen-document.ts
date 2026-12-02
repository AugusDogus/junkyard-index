import { createHash } from "node:crypto";
import { Clock, Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";

const transportPath = "/_internal/killeen-document";
const canonicalPath = "/junkyards/texas/195-used-auto-parts-killeen";

export function killeenDocumentPath(path: string) {
  if (path === transportPath) return canonicalPath;

  if (path === transportPath + "/page/2") return canonicalPath + "/page/2";
}

const milliseconds = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

export const AcceptedKilleenPublication = Schema.Struct({
  source: Schema.Literal("vinplus"),
  yard: Schema.Literal("killeen"),
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  runId: Schema.String.check(Schema.isUUID(4)),
  closureSha256: sha256,
  sourceStartedAt: milliseconds,
  committedAt: milliseconds,
  sourcePublishedAt: milliseconds,
  checkedAt: milliseconds,
  directoryCommittedAt: milliseconds,
  accepted: Schema.Natural,
  observed: Schema.Natural,
  yardCount: Schema.Natural,
  yardObserved: Schema.Natural,
});

export const KilleenDocumentProof = Schema.Struct({
  ...AcceptedKilleenPublication.fields,
  version: Schema.Literal(1),
  yardPublishedAt: milliseconds,
  summaryHash: Schema.String.check(Schema.isPattern(/^\d+:[a-z0-9]+$/u)),
  nearbySha256: sha256,
  lastArrivalAt: Schema.NullOr(milliseconds),
  weeklyArrivals: Schema.NullOr(Schema.Natural),
  renderedAt: milliseconds,
  validUntil: milliseconds,
});

export const killeenProofHeader = "x-junkyard-yard-publication";

export const documentSha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function headerValue(
  proof: typeof KilleenDocumentProof.Type,
  canonical: string,
  shell: string,
  document: string,
) {
  const value = {
    ...proof,
    canonical,
    shellSha256: documentSha256(shell),
    bodySha256: documentSha256(document),
  };

  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export const serveKilleenDocument = Effect.fnUntraced(function* (
  method: string,
  path: string,
  shell: string,
  html: string,
  model: {
    canonical: string;
    noIndexFollow: boolean;
    proof?: typeof KilleenDocumentProof.Type | undefined;
  },
) {
  const { proof, canonical } = model;

  if (
    !proof ||
    canonical !== path ||
    model.noIndexFollow ||
    proof.validUntil <= (yield* Clock.currentTimeMillis)
  )
    return HttpServerResponse.empty({ status: 503 });

  const contentType = "text/html; charset=utf-8";

  const headers = {
    [killeenProofHeader]: headerValue(proof, canonical, shell, html),
    "content-type": contentType,
    "content-length": String(Buffer.byteLength(html)),
  };

  return method === "HEAD"
    ? HttpServerResponse.empty({ status: 200, headers })
    : HttpServerResponse.text(html, { contentType, headers });
});
