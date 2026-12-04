import { createHash } from "node:crypto";
import { Schema } from "effect";

const string = (max: number) => Schema.String.check(Schema.isMaxLength(max));

const control = Schema.Struct({
  path: string(300).check(Schema.isMinLength(1)),
  label: string(100).check(Schema.isMinLength(1)),
  count: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20_000 })),
});

export const decodeControl = Schema.decodeUnknownSync(control);

export type CentralControl = typeof control.Type;

const record = Schema.Tuple([
  string(100),
  string(30),
  string(200),
  string(100),
  string(1000),
  Schema.NullOr(string(1500)),
]);

export const decodeRecord = Schema.decodeUnknownSync(record);

export type CentralRecord = typeof record.Type;

export const centralHash = (value: readonly string[] | readonly CentralRecord[]) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
