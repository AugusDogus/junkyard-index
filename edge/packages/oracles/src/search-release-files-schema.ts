import { Schema } from "effect";
import { WINDOW_START } from "./hourly-shadow-inputs.ts";

export const custodyHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const filename = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u));
const file = Schema.Struct({ file: filename, sha256: custodyHash });

export type ReleaseFilePin = typeof file.Type;

const hour = Schema.Struct({
  buyer: custodyHash,
  supplement: Schema.NullOr(custodyHash),
  slots: Schema.NullOr(custodyHash),
});

const corpus = Schema.Struct({
  corpus: file,
  replay: file,
  leads: Schema.optionalKey(file),
  ranks: Schema.optionalKey(file),
  history: Schema.optionalKey(file),
  pairs: Schema.optionalKey(file),
  rosters: Schema.optionalKey(Schema.Array(Schema.Struct({ roster: file, receipt: file }))),
});

const day = Schema.Struct({
  corpus: Schema.optionalKey(corpus),
  corpusRun: Schema.optionalKey(file),
  goldens: Schema.optionalKey(Schema.Struct({ legacy: file, candidate: Schema.optionalKey(file) })),
});

const version = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u),
);

export const ReleaseCustody = Schema.Struct({
  version: Schema.Literal(1),
  windowStart: Schema.Literal(WINDOW_START),
  approvedVersions: Schema.Array(version).check(
    Schema.makeFilter((values) => new Set(values).size === values.length),
  ),
  hours: Schema.Array(Schema.NullOr(hour)).check(
    Schema.makeFilter((values) => values.length === 48),
  ),
  scopes: Schema.optionalKey(Schema.Array(file)),
  days: Schema.Tuple([day, day]),
});

export const slotRoster = Schema.Array(Schema.NullOr(custodyHash)).check(
  Schema.makeFilter((values) => values.length === 16),
);
