import { PgClient } from "@effect/sql-pg";
import { ConfigProvider, Effect, Redacted } from "effect";
import { candidateArchive } from "./candidate-archive.ts";
import { syncCandidateHour } from "./candidate-hour-sync.ts";
import { attestCandidateReader } from "./candidate-reader.ts";
import { candidateRelayClient } from "./candidate-relay.ts";
import { candidateRoles } from "./candidate-roles.ts";
import { observeCandidate } from "./candidate-witness.ts";

export async function candidateObserver() {
  const roles = await candidateRoles("/home/user/candidate-observation-roles");
  const archive = candidateArchive(roles.relay);

  const config = ConfigProvider.layer(
    ConfigProvider.fromUnknown({ CANDIDATE_WITNESS_READER_URL: Redacted.value(roles.reader) }),
  );

  const preflight = async () => {
    await Effect.runPromise(
      attestCandidateReader.pipe(
        Effect.provide(PgClient.layer({ url: roles.reader, maxConnections: 1, prepare: false })),
      ),
    );
  };

  const measure = async (body: string, sha: string, index: number, version: string) =>
    JSON.stringify(
      await Effect.runPromise(
        observeCandidate(body, sha, index, version, candidateRelayClient(roles.relay)).pipe(
          Effect.provide(config),
        ),
      ),
    );

  return (directory: string, index: number, version: string, expectedBuyer?: string) =>
    syncCandidateHour(
      directory,
      index,
      version,
      archive,
      preflight,
      measure,
      Date.now,
      expectedBuyer,
    );
}
