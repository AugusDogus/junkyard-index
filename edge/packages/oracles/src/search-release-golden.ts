import { isDeepStrictEqual } from "node:util";
import { Effect, Option, Schema } from "effect";
import { BuyerAccess, type SearchSpec } from "@junkyard-index/search";
import { readCorpusWorker } from "./search-release-corpus-worker.ts";
import { digest, requestDigest } from "./candidate-slot.ts";
import { CaptureFailed } from "./private-capture.ts";
import { parseRecordedRequest } from "./replay-request.ts";
import type { CorpusFile } from "./search-release-corpus-data.ts";
import { goldenRoster } from "./search-release-golden-roster.ts";
import {
  batchGolden,
  CandidateGoldens,
  LegacyGoldens,
  singleGolden,
} from "./search-release-golden-data.ts";

export type SearchReleaseGoldenInput = {
  readonly legacy: CorpusFile;
  readonly candidate?: CorpusFile | undefined;
};

type Source = (typeof LegacyGoldens.Type)["cases"][number];

type Candidate = (typeof CandidateGoldens.Type)["cases"][number];

type State = "passed" | "failed" | "unknown";

const point = (state: State, reason: string) => ({ state, reason });
const unknown = (reason: string) => point("unknown", reason);

function body(file: CorpusFile) {
  return digest(file.bytes) === file.sha256
    ? Effect.succeed(file.bytes)
    : Effect.fail(
        new CaptureFailed({
          message: "A fixed search capture differs from its approved fingerprint.",
        }),
      );
}

const transcript = Schema.fromJsonString(
  Schema.Struct({ url: Schema.String, requestBody: Schema.String, responseBody: Schema.String }),
);

const sent = Schema.fromJsonString(Schema.Struct({ access: BuyerAccess }));

const invocationTime = Schema.fromJsonString(
  Schema.Struct({ timestamp: Schema.Union([Schema.Natural, Schema.String]) }),
);

function rosterHash(scope: string, access: BuyerAccess, vins: readonly string[]) {
  // Only the eligible VINs of this effective query and buyer scope participate.
  return digest(JSON.stringify([scope, access.tier, [...vins].sort()]));
}

type LegacyPage = typeof singleGolden.Type;

type Measurement = ReturnType<typeof readCorpusWorker>;

type Rosters = {
  legacy: Pick<Source, "roster" | "capturedAt" | "responseBody">;
  candidate: Pick<Candidate, "roster">;
  candidateAt: string;
  candidateResponseSha256: string;
};

const unmeasured = (reason: string) => ({
  ...unknown(reason),
  candidateAt: null,
  workerVersion: null,
});

function comparePage(
  old: LegacyPage,
  measured: Measurement,
  spec: SearchSpec,
  access: BuyerAccess,
  key: string,
  rosters: Rosters,
) {
  const flags = [old.exhaustive?.nbHits, old.exhaustiveNbHits].filter((f) => f !== undefined);

  if (!flags.length || flags.some((f) => !f)) return unknown("legacy-total-not-proven-exact");
  const members = new Map(old.hits.map((row) => [row.objectID, row]));

  if (
    members.size !== old.hits.length ||
    old.hits.length !==
      Math.min(old.hitsPerPage, Math.max(0, old.nbHits - old.page * old.hitsPerPage))
  )
    return unknown("incomplete-or-contradictory-legacy-page");
  const fresh = measured.result;

  if (fresh.hits.some((hit) => access.hiddenSources.includes(hit.source)))
    return point("failed", "candidate-returned-hidden-source");

  if (fresh.nbHits !== old.nbHits || fresh.hits.length !== old.hits.length)
    return point("failed", "candidate-count-or-cardinality");

  const expectedIds = goldenRoster(
    rosters.legacy.roster,
    {
      side: "legacy",
      requestSha256: key,
      tier: access.tier,
      capturedAt: rosters.legacy.capturedAt,
      responseSha256: digest(rosters.legacy.responseBody),
    },
    [...members.keys()],
    old.nbHits,
    old.page,
  );

  const candidateIds = goldenRoster(
    rosters.candidate.roster,
    {
      side: "candidate",
      requestSha256: key,
      tier: access.tier,
      capturedAt: rosters.candidateAt,
      responseSha256: rosters.candidateResponseSha256,
    },
    fresh.hits.map((h) => h.objectID),
    fresh.nbHits,
    spec.page,
  );

  if (!expectedIds || !candidateIds) return unknown("complete-scoped-roster-unverified");
  const expectedRosterSha256 = rosterHash(key, access, expectedIds);
  const candidateRosterSha256 = rosterHash(key, access, candidateIds);

  if (expectedRosterSha256 !== candidateRosterSha256)
    return {
      ...point("failed", "eligible-vins-differ"),
      expectedRosterSha256,
      candidateRosterSha256,
    };

  for (const [index, hit] of fresh.hits.entries()) {
    const prior = old.hits[index];

    if (prior?.objectID === hit.objectID) continue;
    const row = members.get(hit.objectID);

    // Only the two custom ranks vary on the supported text-free primary query.
    if (
      spec.terms.length ||
      prior?.arrivalDateKnown === undefined ||
      prior.availableDateTs === undefined ||
      row?.arrivalDateKnown === undefined ||
      row.availableDateTs === undefined
    )
      return unknown("rank-peer-evidence-missing");

    if (
      prior.arrivalDateKnown !== row.arrivalDateKnown ||
      prior.availableDateTs !== row.availableDateTs
    )
      return point("failed", "different-legacy-rank");
  }

  return {
    ...point("passed", "complete-fixed-api-answer"),
    expectedRosterSha256,
    candidateRosterSha256,
  };
}

function compare(source: Source, candidate: Candidate, approvedVersions: readonly string[]) {
  return Effect.gen(function* () {
    if (
      source.status !== 200 ||
      !source.access ||
      !candidate.access ||
      source.route !== candidate.route ||
      !isDeepStrictEqual(source.access, candidate.access)
    )
      return unmeasured("effective-access-or-route-unverified");

    const expected =
      source.pathname === "/1/indexes/*/queries"
        ? Option.map(
            Schema.decodeUnknownOption(batchGolden)(source.responseBody),
            (b) => b.results[0],
          )
        : Schema.decodeUnknownOption(singleGolden)(source.responseBody);

    const parsed = yield* parseRecordedRequest(source.pathname, source.requestBody).pipe(
      Effect.option,
    );

    if (Option.isNone(expected) || Option.isNone(parsed))
      return unmeasured("missing-complete-api-request-or-response");
    const old = expected.value;
    const spec = { ...parsed.value, page: old.page, hitsPerPage: old.hitsPerPage };
    const key = requestDigest({ spec, hidden: [...source.access.hiddenSources].sort() });

    const measurement = yield* Effect.try({
      try: () => {
        const measured = readCorpusWorker(candidate.worker, key);
        const http = Schema.decodeUnknownSync(transcript)(candidate.worker.transcript.bytes);

        if (new URL(http.url).pathname !== "/internal/buyer-search") throw Error();
        const { access } = Schema.decodeUnknownSync(sent)(http.requestBody);

        // Request fingerprints normalize equivalent backend pagination. The raw
        // buyer request separately establishes which tier the Worker evaluated.
        if (access.tier !== source.access?.tier) throw Error();

        const rawAt = Schema.decodeUnknownSync(invocationTime)(
          candidate.worker.invocation.bytes,
        ).timestamp;

        const at = Schema.is(Schema.Natural)(rawAt) ? rawAt : Date.parse(rawAt);

        if (!Number.isFinite(new Date(at).getTime())) throw Error();

        return { measured, at, candidateResponseSha256: digest(http.responseBody) };
      },
      catch: () =>
        new CaptureFailed({
          message:
            "Could not corroborate the fixed query's raw buyer request and Cloudflare invocation.",
        }),
    }).pipe(Effect.option);

    if (Option.isNone(measurement))
      return unmeasured("uncorroborated-worker-request-or-invocation");
    const { measured, at } = measurement.value;

    const evidence = {
      candidateAt: new Date(at).toISOString(),
      workerVersion: measured.workerVersion,
    };

    const answer = !approvedVersions.includes(measured.workerVersion)
      ? unknown("unapproved-candidate-worker")
      : measured.startedAt < Date.parse(source.capturedAt)
        ? unknown("candidate-predates-fixed-master")
        : comparePage(old, measured, spec, source.access, key, {
            legacy: source,
            candidate,
            candidateAt: evidence.candidateAt,
            candidateResponseSha256: measurement.value.candidateResponseSha256,
          });

    return { ...answer, ...evidence };
  });
}

export function evaluateSearchGoldens(
  input: SearchReleaseGoldenInput | undefined,
  approvedVersions: readonly string[],
) {
  return Effect.gen(function* () {
    if (!input)
      return {
        passed: 0,
        failed: 0,
        unknown: 1,
        rows: [],
        reason: "missing-fixed-legacy-api-master",
      };
    const strict = { onExcessProperty: "error" } as const;

    const legacy = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(LegacyGoldens))(
      yield* body(input.legacy),
      strict,
    ).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message:
              "Invalid fixed search master. Restore the independently approved production capture.",
          }),
      ),
    );

    const replay = input.candidate
      ? yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CandidateGoldens))(
          yield* body(input.candidate),
          strict,
        ).pipe(
          Effect.mapError(
            () =>
              new CaptureFailed({
                message:
                  "Invalid fixed search replay. Restore its independently captured Worker evidence.",
              }),
          ),
        )
      : undefined;

    if (
      replay &&
      (replay.legacySha256 !== input.legacy.sha256 ||
        replay.cases.some((c) => c.ordinal >= legacy.cases.length))
    )
      return yield* new CaptureFailed({
        message: "The fixed candidate replay identifies a different legacy archive or case.",
      });

    const rows = yield* Effect.forEach(legacy.cases, (source, ordinal) =>
      Effect.gen(function* () {
        const matches = replay?.cases.filter((c) => c.ordinal === ordinal);
        const c = matches?.length === 1 ? matches[0] : undefined;

        const outcome = !c
          ? unmeasured("absent-or-ambiguous-candidate-case")
          : yield* compare(source, c, approvedVersions);

        return {
          ordinal,
          sourceAt: source.capturedAt,
          legacyDeployment: legacy.deployment,
          ...outcome,
        };
      }),
    );

    return {
      rows,
      passed: rows.filter((r) => r.state === "passed").length,
      failed: rows.filter((r) => r.state === "failed").length,
      unknown: rows.filter((r) => r.state === "unknown").length,
      reason: "fixed-api-cases",
    };
  });
}
