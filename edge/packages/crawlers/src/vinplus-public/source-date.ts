import { Schema } from "effect";
import { vinplusPublicDate } from "../vinplus/date.ts";

export function vinplusSourceDate(value: Schema.Json | undefined) {
  if (
    !Schema.is(Schema.String)(value) ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/.test(value)
  )
    return null;

  return vinplusPublicDate(value)?.day ?? null;
}
