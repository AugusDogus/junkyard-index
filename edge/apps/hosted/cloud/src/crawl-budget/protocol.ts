import { Schema } from "effect";

export const UtcBudgetDay = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
  Schema.makeFilter(
    (d) =>
      Number.isFinite(Date.parse(d + "T00:00:00Z")) &&
      new Date(Date.parse(d + "T00:00:00Z")).toISOString().slice(0, 10) === d,
  ),
);

export type Dispatch = (
  | { kind: "paired"; day: string; ordinal: number; workerStart: number }
  | { kind: "fallback"; day: string; runId: string }
) & { yard: "bristol" | "tulsa" };

export const Stack = Schema.Literals(["cloudflare", "vercel"]);

export type Stack = typeof Stack.Type;

const name = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const id = Schema.String.check(Schema.isUUID(4));

const url = Schema.URLFromString.check(
  Schema.makeFilter(
    (value) =>
      ["https:", "http:"].includes(value.protocol) &&
      !value.username &&
      !value.password &&
      !value.hash &&
      !value.hostname.endsWith("."),
  ),
);

const inventory = Schema.Struct({ kind: Schema.Literal("inventory"), localYard: name, url });

const discovery = Schema.Struct({
  kind: Schema.Literal("discovery"),
  method: Schema.Literal("GET"),
  url,
});

const single = Schema.Struct({
  id,
  source: name,
  destination: Schema.Union([inventory, discovery]),
});

const sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

const grouped = Schema.Struct({
  id,
  source: name,
  destination: Schema.Struct({
    kind: Schema.Literal("group"),
    url,
    method: Schema.Literals(["GET", "POST"]),
    localYards: Schema.Array(name).check(Schema.isMaxLength(256), Schema.isUnique()),
  }),
  native: Schema.Struct({ runId: id, logicalKeySha256: sha256, requestBodySha256: sha256 }),
});

export type GroupAdmission = typeof grouped.Type;

export const Admission = Schema.Union([single, grouped]);

export type Admission = typeof Admission.Type;

export const Completion = Schema.Struct({
  id,
  outcome: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("unanswered") }),
    Schema.Struct({
      kind: Schema.Literal("response"),
      status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
      challenge: Schema.Boolean,
      retryAfter: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
    }),
  ]),
});

export type Completion = typeof Completion.Type;

// A malformed blocking header holds the scope for manual reconciliation.
export const retryAfterDate = (header: string | null, now: number) => {
  if (header === null) return new Date(now).toISOString();
  const value = header.trim();

  const timestamp = /^\d+$/.test(value)
    ? now + Number(value) * 1000
    : /^[a-z]{3,9}[ ,]/i.test(value)
      ? Date.parse(value)
      : NaN;

  const date = new Date(timestamp);

  return Number.isFinite(date.getTime()) ? date.toISOString() : "infinity";
};
