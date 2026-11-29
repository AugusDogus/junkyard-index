import { Cause, Effect, Runtime } from "effect";
import { ProviderFailure } from "./provider-failure";

/**
 * Why a provider rejected its crawl.
 *
 * - deterministic: the provider's data fails a parsing, closing-control or
 *   quality guard. A recrawl the same day sees the same data, so the source
 *   is done for the day.
 * - transient: the crawl could not prove completeness for a reason that
 *   passes, such as a host that kept rate-limiting or a catalog that changed
 *   while it was read. The source retries after its usual delay within its
 *   daily attempts.
 */
export type ValidationRejectionKind = "deterministic" | "transient";

// Keep the provider's existing error type and identity. The durable fetch
// boundary consumes this marker before Workflow serialization can discard it.
const rejections = new WeakMap<object, ValidationRejectionKind>();

/** Marks `error` as a provider rejection. A transient mark is never
 * downgraded, so a provider wrapper cannot hide a transient cause. */
export function validationRejection<E>(
  error: E,
  kind: ValidationRejectionKind = "deterministic",
): E {
  if (
    typeof error === "object" &&
    error !== null &&
    rejections.get(error) !== "transient"
  )
    rejections.set(error, kind);
  return error;
}

/** Marks `error` as a rejection that a later crawl the same day can clear. */
export function transientRejection<E>(error: E): E {
  return validationRejection(error, "transient");
}

/** `error` with the rejection kind `cause` carries, for a provider wrapper
 * that keeps only its cause's message. An enforced oversize body then still
 * ends the attempt instead of being step retried. */
export function carryRejection<E>(cause: unknown, error: E): E {
  const kind = validationRejectionKind(cause);
  return kind === null ? error : validationRejection(error, kind);
}

/** Synchronous provider parsing, closing controls and quality guards cannot be
 * repaired by retrying the same step on the same frozen crawl, so they reject
 * the crawl instead of retrying (HTTP/body effects stay step retries). The
 * rejection is deterministic unless `run` threw an error marked with
 * `transientRejection`, such as closing drift a fresh crawl can pass. */
export function ingestionValidation<A, E>(options: {
  try: () => A;
  catch: (cause: unknown) => E;
}): Effect.Effect<A, E> {
  return Effect.try(options).pipe(
    Effect.mapError((error) => validationRejection(error)),
  );
}

/**
 * The rejection kind marked anywhere in `error`'s causes, or null when it is
 * not a rejection (an ordinary failure the step retries). A transient mark
 * anywhere wins over a deterministic wrapper. A `ProviderFailure` anywhere is
 * never deterministic: the provider's data was never read.
 */
export function validationRejectionKind(
  error: unknown,
): ValidationRejectionKind | null {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  let found: ValidationRejectionKind | null = null;
  let unreadBody = false;
  while (pending.length) {
    const current = pending.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    if (typeof current !== "object" || current === null) continue;
    const kind = rejections.get(current);
    if (kind === "transient") return kind;
    if (kind) found = kind;
    if (current instanceof ProviderFailure) unreadBody = true;
    if (Runtime.isFiberFailure(current))
      pending.push(...Cause.failures(current[Runtime.FiberFailureCauseId]));
    if ("cause" in current) pending.push(current.cause);
  }
  return unreadBody ? null : found;
}

export function isValidationRejection(error: unknown): boolean {
  return validationRejectionKind(error) !== null;
}
