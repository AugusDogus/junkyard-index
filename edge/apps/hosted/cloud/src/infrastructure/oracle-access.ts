import { createHash, timingSafeEqual } from "node:crypto";
import { Config, Effect, Redacted, Schema } from "effect";

export const oracleKeyName = "PARALLEL_ORACLE_KEY";

export const oracleKey = Config.Redacted(oracleKeyName).pipe(
  Effect.flatMap(
    Schema.decodeUnknownEffect(
      Schema.Redacted(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
    ),
  ),
);

const digest = (text: string) => createHash("sha256").update(text).digest();

export const hasOracleAccess = (authorization: string | undefined) =>
  oracleKey.pipe(
    Effect.orDie,
    Effect.map((key) =>
      timingSafeEqual(digest(authorization ?? ""), digest(`Bearer ${Redacted.value(key)}`)),
    ),
  );
