import { Schema } from "effect";
import { LockTimeoutError, type SqlError } from "effect/sql/SqlError";

const isPgLockNotAvailableCause = Schema.is(Schema.Struct({ code: Schema.Literal("55P03") }));

export function isLockTimeoutError(error: SqlError): boolean {
  return error.reason instanceof LockTimeoutError || isPgLockNotAvailableCause(error.reason.cause);
}
